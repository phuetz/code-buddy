import {
  Minus,
  Square,
  X,
  Copy,
  Bell,
  HelpCircle,
  Power,
  Loader2,
  Headphones,
  Network,
  Book,
  Search,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../store';
import { useUnreadNotificationCount } from '../store/selectors';
import { effectiveView } from '../store/primary-view';
import { TabBar } from './TabBar';
import { Tooltip } from './Tooltip';
import { PresenceIndicator } from './PresenceIndicator';
import { HealthBadge } from './HealthBadge';
import { ServerDashboard } from './ServerDashboard';
import { RunnerBadge } from './RunnerBadge';
import { ClipboardSummaryLauncher } from './settings/ClipboardSummaryLauncher';
import { VoiceChatOverlay } from './VoiceChatOverlay';
import { LiveBudgetMeter } from './LiveBudgetMeter';
import { APP_NAME } from '../brand';

const isMac = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';

export function Titlebar() {
  const { t } = useTranslation();
  const [isMaximized, setIsMaximized] = useState(false);
  const unreadCount = useUnreadNotificationCount();
  const setShowNotificationCenter = useAppStore((s) => s.setShowNotificationCenter);
  const showNotificationCenter = useAppStore((s) => s.showNotificationCenter);
  const newShellEnabled = useAppStore((s) => s.newShellEnabled);

  const handleMinimize = () => {
    window.electronAPI?.window.minimize();
  };

  const handleMaximize = () => {
    window.electronAPI?.window.maximize();
    setIsMaximized(!isMaximized);
  };

  const handleClose = () => {
    window.electronAPI?.window.close();
  };

  if (newShellEnabled) return <ShellTitlebar />;

  return (
    <div
      className={`h-10 overflow-hidden bg-background-secondary border-b border-border flex items-center titlebar-drag shrink-0 ${
        isMac ? 'justify-start pl-20' : 'justify-start'
      }`}
    >
      {/* macOS: Traffic lights are positioned by trafficLightPosition, we just need left padding */}

      {/* Tab bar (Phase 2 step 14) */}
      <div className="flex-1 min-w-0 flex items-center pl-2">
        <TabBar />
      </div>

      {/* Live cost for the new-shell home. Model selection is in the composer. */}
      <TitlebarModelCost />

      {/* Backend health badge (auto-polls /api/health with backoff; hidden when disabled). */}
      <div className="titlebar-no-drag px-2 flex items-center ml-auto">
        <HealthBadge />
      </div>

      {/* Presence indicator (face memory) — opens EnrollmentDialog on click. */}
      <div className="titlebar-no-drag hidden items-center px-2 lg:flex">
        <PresenceIndicator
          onEnrollClicked={() => useAppStore.getState().setShowEnrollmentDialog(true)}
        />
      </div>

      {/* Runner badge — shows engine vs pi status (Cowork-on-core migration P3) */}
      <div className="hidden h-full lg:block"><RunnerBadge /></div>

      {/* Clipboard summary (Lisa-derived) */}
      <div className="hidden h-full md:block"><ClipboardSummaryLauncher compact /></div>

      {/* Voice chat overlay (Lisa-derived) */}
      <div className="hidden h-full md:block"><VoiceOverlayButton /></div>

      {/* Remote backend indicator (Phase B3) — shows when chat/sessions run remotely */}
      <RemoteBackendIndicator />

      {/* Code Buddy HTTP server toggle — boots `src/server/index.ts` in-process */}
      <ServerToggle />

      {/* Documentation */}
      <Tooltip label={t('helpDocs.title', 'Documentation')} side="bottom" className="hidden h-full md:block">
        <button
          onClick={() => useAppStore.getState().setShowHelpDocs(true, null)}
          className="w-10 h-full flex items-center justify-center titlebar-no-drag hover:bg-surface transition-colors"
          aria-label={t('titlebar.showDocumentation', 'Show documentation')}
          data-testid="documentation-button"
        >
          <Book className="w-4 h-4 text-text-secondary" />
        </button>
      </Tooltip>

      {/* Keyboard shortcuts help (Ctrl+/) */}
      <Tooltip label={t('shortcutsDialog.title', 'Keyboard shortcuts (Ctrl+/)')} side="bottom" className="hidden h-full sm:block">
        <button
          onClick={() => useAppStore.getState().setShowShortcutsDialog(true)}
          className="w-10 h-full flex items-center justify-center titlebar-no-drag hover:bg-surface transition-colors"
          aria-label={t('titlebar.showShortcuts', 'Show keyboard shortcuts')}
          data-testid="shortcuts-help-button"
        >
          <HelpCircle className="w-4 h-4 text-text-secondary" />
        </button>
      </Tooltip>

      {/* Notification bell (Claude Cowork parity) */}
      <Tooltip label={t('notifications.title')} side="bottom" className="h-full">
      <button
        onClick={() => setShowNotificationCenter(!showNotificationCenter)}
        className={`w-10 h-full flex items-center justify-center titlebar-no-drag hover:bg-surface transition-colors relative ${
          isMac ? 'mr-2' : ''
        }`}
        aria-label={t('notifications.title')}
      >
        <Bell className="w-4 h-4 text-text-secondary" />
        {unreadCount > 0 && (
          <span className="absolute top-1.5 right-1.5 min-w-[14px] h-[14px] px-1 rounded-full bg-red-500 text-white text-[9px] font-bold flex items-center justify-center">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>
      </Tooltip>

      {/* Window Controls (for Windows/Linux - macOS uses native traffic lights) */}
      {!isMac && (
        <div className="flex items-center titlebar-no-drag h-full">
          <button
            onClick={handleMinimize}
            className="hidden w-12 h-full items-center justify-center hover:bg-surface transition-colors sm:flex"
            title={t('window.minimize')}
          >
            <Minus className="w-4 h-4 text-text-secondary" />
          </button>
          <button
            onClick={handleMaximize}
            className="hidden w-12 h-full items-center justify-center hover:bg-surface transition-colors sm:flex"
            title={isMaximized ? t('window.restore') : t('window.maximize')}
          >
            {isMaximized ? (
              <Copy className="w-3.5 h-3.5 text-text-secondary" />
            ) : (
              <Square className="w-3.5 h-3.5 text-text-secondary" />
            )}
          </button>
          <button
            onClick={handleClose}
            className="w-12 h-full flex items-center justify-center hover:bg-red-500 transition-colors group"
            title={t('window.close')}
            aria-label={`${t('window.close')} ${APP_NAME}`}
          >
            <X className="w-4 h-4 text-text-secondary group-hover:text-white" />
          </button>
        </div>
      )}
    </div>
  );
}

/** Destinations dont le contenu porte sur la session active : le fil d'Ariane y affiche son titre. */
const SESSION_VIEWS: ReadonlySet<string> = new Set(['threads', 'studio']);

/** The app toolbar has four controls; native window actions are separate. */
function ShellTitlebar() {
  const { t } = useTranslation();
  const session = useAppStore((s) => s.sessions.find((item) => item.id === s.activeSessionId));
  const rawView = useAppStore((s) => s.primaryView);
  // Un état brut peut encore porter une ancienne valeur (état restauré) : on affiche toujours une des cinq destinations.
  const view = effectiveView(rawView, { hasSession: Boolean(session) });
  // Les Réglages recouvrent la destination : le fil d'Ariane nomme ce qui est affiché (essai réel du 21/11).
  const settingsOpen = useAppStore((s) => s.showSettings);
  const defaultMode = useAppStore((s) => s.permissionMode);
  const unread = useUnreadNotificationCount();
  const [maximized, setMaximized] = useState(false);
  const [saving, setSaving] = useState(false);
  const changeMode = async (mode: typeof defaultMode) => {
    setSaving(true);
    try {
      const result = session
        ? await window.electronAPI?.session.updateSettings(session.id, { permissionMode: mode })
        : await window.electronAPI?.permission.setMode(mode);
      if (!result) throw new Error('Permission change refused');
      const store = useAppStore.getState();
      if (session) store.updateSession(session.id, { permissionMode: mode });
      if (!session || store.activeSessionId === session.id) store.setPermissionMode(mode);
    } catch {
      useAppStore.getState().setGlobalNotice({ id: 'topbar-permission', type: 'error', message: t('shell.topbar.permissionFailed'), messageKey: 'shell.topbar.permissionFailed' });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className={`h-10 shrink-0 flex items-center border-b border-border bg-background-secondary titlebar-drag ${isMac ? 'pl-20' : ''}`} data-testid="shell-titlebar">
      <nav aria-label={t('shell.topbar.breadcrumb')} className="flex-1 min-w-0 flex items-center gap-2 px-3 text-xs text-text-secondary">
        {/* Une seule navigation gardée (session vidée + Accueil) : refusée, la session reste active. */}
        <button className="titlebar-no-drag hover:text-text-primary shrink-0" onClick={() => useAppStore.getState().startNewSession()}>{APP_NAME}</button>
        <span aria-hidden="true">/</span>
        <span className="truncate">{settingsOpen ? t('settings.title') : t(`shell.rail.${view}.label`)}</span>
        {/* Recette du 11/10 (DEF-06) : le titre de session n'apparaît que là où l'on travaille sur elle
            (Fils, App Studio) ; sur Accueil, Atelier ou Flotte il faisait croire qu'on était resté dans le fil. */}
        {session && !settingsOpen && SESSION_VIEWS.has(view) && <><span aria-hidden="true">/</span><span className="truncate text-text-primary" title={session.title}>{session.title}</span></>}
      </nav>
      <div className="titlebar-no-drag flex h-full items-center gap-2">
        <button className="h-full px-3 hover:bg-surface text-text-secondary" aria-label={t('globalSearch.placeholder')} title={t('globalSearch.placeholder')} onClick={() => useAppStore.getState().setShowGlobalSearch(true)}><Search size={16} /></button>
        <select aria-label={t('shell.topbar.permission')} value={session?.permissionMode ?? defaultMode} disabled={saving} onChange={(e) => void changeMode(e.target.value as typeof defaultMode)} className="max-w-36 rounded border border-border bg-surface px-2 py-1 text-xs text-text-primary">
          {(['default', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions'] as const).map((mode) => <option key={mode} value={mode}>{t(`shell.topbar.modes.${mode}`)}</option>)}
        </select>
        <button className="relative h-full w-10 hover:bg-surface text-text-secondary" aria-label={t('notifications.title')} onClick={() => {
          const store = useAppStore.getState();
          store.setShowNotificationCenter(!store.showNotificationCenter);
        }}>
          <Bell size={16} className="mx-auto" />
          {unread > 0 && <span className="absolute top-1 right-1 rounded-full bg-accent px-1 text-[9px] text-accent-foreground">{unread > 9 ? '9+' : unread}</span>}
        </button>
      </div>
      {!isMac && <div className="titlebar-no-drag flex h-full" data-testid="window-controls">
        <button className="w-10 hover:bg-surface text-text-secondary" title={t('window.minimize')} onClick={() => window.electronAPI?.window.minimize()}><Minus size={14} className="mx-auto" /></button>
        <button className="w-10 hover:bg-surface text-text-secondary" title={maximized ? t('window.restore') : t('window.maximize')} onClick={() => { window.electronAPI?.window.maximize(); setMaximized(!maximized); }}><Square size={14} className="mx-auto" /></button>
        <button className="w-10 hover:bg-error hover:text-white text-text-secondary" title={t('window.close')} onClick={() => window.electronAPI?.window.close()}><X size={14} className="mx-auto" /></button>
      </div>}
      <VoiceOverlayButton showButton={false} />
    </div>
  );
}

/**
 * Live budget stays in the titlebar; model selection lives in every composer. Gated on
 * newShellEnabled → the old shell is byte-for-byte unchanged. LiveBudgetMeter self-hides until there
 * is cost data, so the home stays clean until the first paid turn.
 */
function TitlebarModelCost() {
  const newShellEnabled = useAppStore((s) => s.newShellEnabled);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  if (!newShellEnabled || activeSessionId) return null;

  return (
    <div className="titlebar-no-drag hidden items-center gap-1.5 px-2 h-full xl:flex">
      <LiveBudgetMeter />
    </div>
  );
}

interface ServerStatusShape {
  running: boolean;
  port: number | null;
  host: string | null;
  websocket: boolean;
  error?: string | null;
}

/**
 * Voice chat overlay launcher (Lisa-derived). Bigger / dedicated
 * voice-first composer that complements the small MicButton inside
 * ChatView. Opens a modal with a 24×24 mic, editable transcript, and
 * Settings drawer for Piper TTS rate / auto-speak.
 */
function VoiceOverlayButton({ showButton = true }: { showButton?: boolean }) {
  const { t } = useTranslation();
  // E7, reprise 4 : l'ouverture vit dans le store (`showVoiceChatOverlay`), plus en état local, pour
  // qu'une navigation ferme le volet au lieu de le laisser par-dessus la destination.
  const open = useAppStore((s) => s.showVoiceChatOverlay);
  const setOpen = useAppStore((s) => s.setShowVoiceChatOverlay);

  useEffect(() => {
    const openVoiceChat = () => setOpen(true);
    window.addEventListener('cowork:open-voice-chat', openVoiceChat);
    return () => window.removeEventListener('cowork:open-voice-chat', openVoiceChat);
  }, [setOpen]);

  return (
    <>
      {showButton && <Tooltip label={t('voiceOverlay.button', 'Voice chat overlay')} side="bottom" className="h-full">
        <button
          onClick={() => setOpen(true)}
          className="w-10 h-full flex items-center justify-center titlebar-no-drag hover:bg-surface transition-colors"
          aria-label={t('titlebar.voiceOverlay', 'Voice chat overlay')}
          data-testid="voice-overlay-button"
        >
          <Headphones className="w-4 h-4 text-text-secondary" />
        </button>
      </Tooltip>}
      <VoiceChatOverlay isOpen={open} onClose={() => setOpen(false)} />
    </>
  );
}

/**
 * Power button + dot indicator for the Code Buddy HTTP server. Click to
 * toggle (start uses default ports 3000/3001 + WS). Polls every 5s while
 * idle so the UI stays in sync if the server is stopped from elsewhere.
 */
function RemoteBackendIndicator() {
  const { t } = useTranslation();
  const remoteBackend = useAppStore((s) => s.remoteBackend);
  const setRemoteBackend = useAppStore((s) => s.setRemoteBackend);

  // Keep the store in sync with the main-process connection state, even when
  // the user is not on the settings page (the badge lives in the titlebar).
  useEffect(() => {
    const api = window.electronAPI?.remoteBackend;
    if (!api) return;
    let cancelled = false;

    void (async () => {
      try {
        const s = await api.status();
        if (cancelled) return;
        setRemoteBackend({
          connected: s.status === 'connected',
          host: s.status === 'connected' ? (s.host ?? null) : null,
        });
      } catch {
        /* ignore */
      }
    })();

    const unsubscribe = api.onStatus((s) => {
      if (cancelled) return;
      setRemoteBackend({
        connected: s.status === 'connected',
        host: s.status === 'connected' ? (s.host ?? null) : null,
      });
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [setRemoteBackend]);

  if (!remoteBackend.connected) return null;

  return (
    <div
      className="titlebar-no-drag hidden items-center gap-1 px-2 h-full text-success lg:flex"
      title={t('remoteBackend.indicatorTooltip', 'Chat/sessions run on a remote backend')}
      data-testid="remote-backend-indicator"
    >
      <Network className="w-3.5 h-3.5" />
      <span className="text-[11px] font-medium max-w-[140px] truncate">
        {t('remoteBackend.indicator', 'Remote: {{host}}', {
          host: remoteBackend.host ?? '',
        })}
      </span>
    </div>
  );
}

function ServerToggle() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ServerStatusShape>({
    running: false,
    port: null,
    host: null,
    websocket: false,
  });
  const [busy, setBusy] = useState(false);
  const [dashboardOpen, setDashboardOpen] = useState(false);

  // Initial fetch + light polling.
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const s = await window.electronAPI?.server?.status();
        if (!cancelled && s) setStatus(s);
      } catch {
        /* ignore */
      }
    };
    void refresh();
    const id = setInterval(refresh, 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const toggle = async () => {
    if (busy || !window.electronAPI?.server) return;
    setBusy(true);
    try {
      const s = status.running
        ? await window.electronAPI.server.stop()
        : await window.electronAPI.server.start({});
      setStatus(s);
    } finally {
      setBusy(false);
    }
  };

  const tooltip = status.running
    ? t('titlebar.server.tooltipRunning', {
        host: status.host,
        port: status.port,
        websocket: status.websocket ? ' +WS' : '',
        defaultValue: 'Stop Code Buddy server (running on {{host}}:{{port}}{{websocket}}) — right-click for activity dashboard',
      })
    : status.error
      ? t('titlebar.server.tooltipError', {
          error: status.error,
          defaultValue: 'Start Code Buddy server — last error: {{error}}',
        })
      : t('titlebar.server.tooltipStopped', 'Start Code Buddy server (port 3000 + WS gateway 3001) — right-click for dashboard');

  return (
    <>
      <button
        onClick={() => void toggle()}
        onContextMenu={(e) => {
          e.preventDefault();
          setDashboardOpen(true);
        }}
        disabled={busy}
        className="relative w-10 h-full flex items-center justify-center titlebar-no-drag hover:bg-surface transition-colors disabled:opacity-50"
        title={tooltip}
        aria-label={status.running ? t('titlebar.server.stop', 'Stop Code Buddy server') : t('titlebar.server.start', 'Start Code Buddy server')}
        data-testid="server-toggle-button"
      >
        {busy ? (
          <Loader2 className="w-4 h-4 text-text-secondary animate-spin" />
        ) : (
          <Power
            className={`w-4 h-4 ${
              status.running ? 'text-success' : status.error ? 'text-error' : 'text-text-secondary'
            }`}
          />
        )}
        {status.running && !busy && (
          <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-success animate-pulse" />
        )}
      </button>
      <ServerDashboard isOpen={dashboardOpen} onClose={() => setDashboardOpen(false)} />
    </>
  );
}
