import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MoreHorizontal, PanelRight, Plug } from 'lucide-react';
import { useAppStore } from '../store';
import { useActiveSessionId, useCurrentSession, usePermissionMode } from '../store/selectors';
import { APP_NAME } from '../brand';
import type { ExecutionMode, PermissionMode } from '../types';

import { ContextWindowGauge } from './ContextWindowGauge';
import { LiveBudgetMeter } from './LiveBudgetMeter';
import { YoloModeToggle } from './YoloModeToggle';
import { SessionIntelligenceBar } from './SessionIntelligenceBar';
import { PermissionModeSelector } from './PermissionModeSelector';
import { TaskModeToggle } from './TaskModeToggle';
import { BranchSwitcher } from './BranchSwitcher';
import { VoiceOutputToggle } from './VoiceOutputToggle';
import { CompanionThreadToggle } from './CompanionThreadToggle';
import { ScreenHelpButton } from './ScreenHelpButton';

import { useIPC } from '../hooks/useIPC';
import { resultPanelOf } from '../store/result-panel';

/** Narrowest thread header that keeps its controls on one row (E8). */
export const THREAD_HEADER_ROW_MIN_PX = 820;

/**
 * « More » of the thread header (E8): the secondary controls, unchanged components with their real
 * effects, in a small dialog. Escape or a click outside closes it and returns focus to the button.
 */
function ThreadHeaderMore({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (boxRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onPointer);
    };
  }, [open]);
  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('chatHeader.moreTitle')}
        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary"
        data-testid="thread-header-more"
      >
        <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        {t('chatHeader.more')}
      </button>
      {/* Kept mounted (hidden) so each control keeps its own state between openings. */}
      <div
        ref={boxRef}
        role="dialog"
        aria-label={t('chatHeader.moreTitle')}
        hidden={!open}
        className={`absolute right-0 top-full z-40 mt-1 min-w-[14rem] flex-col items-start gap-2 rounded-xl border border-border bg-surface p-2 shadow-xl ${open ? 'flex' : 'hidden'}`}
        data-testid="thread-header-more-panel"
      >
        {children}
      </div>
    </div>
  );
}

export function ChatHeader() {
  const { t } = useTranslation();
  const { isElectron, updateSessionSettings } = useIPC();
  const activeSessionId = useActiveSessionId();
  const activeSession = useCurrentSession();
  const permissionMode = usePermissionMode();
  const sessionPermissionMode = activeSession?.permissionMode ?? permissionMode;
  const newShellEnabled = useAppStore((s) => s.newShellEnabled);
  const toggleResultPanel = useAppStore((s) => s.toggleResultPanel);
  const resultOpen = useAppStore((s) => (activeSessionId ? resultPanelOf(s.resultPanels, activeSessionId).open : false));

  const [activeConnectors, setActiveConnectors] = useState<
    { id: string; name: string; connected: boolean; toolCount: number }[]
  >([]);

  const headerRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const connectorMeasureRef = useRef<HTMLDivElement>(null);
  const [showConnectorLabel, setShowConnectorLabel] = useState(true);
  // E8: below this width the thread header uses two rows (title + More + Result, then the controls):
  // in one row the controls overflowed a 430 px conversation at 1440×900, clipped More and Result and
  // scrolled the whole column sideways (Electron recette).
  const [compactHeader, setCompactHeader] = useState(false);

  useEffect(() => {
    const titleEl = titleRef.current;
    const headerEl = headerRef.current;
    const measureEl = connectorMeasureRef.current;
    if (!titleEl || !headerEl || !measureEl) {
      setShowConnectorLabel(true);
      return;
    }
    const updateLabelVisibility = () => {
      const isTruncated = titleEl.scrollWidth > titleEl.clientWidth;
      const headerStyle = window.getComputedStyle(headerEl);
      const paddingLeft = Number.parseFloat(headerStyle.paddingLeft) || 0;
      const paddingRight = Number.parseFloat(headerStyle.paddingRight) || 0;
      const contentWidth = headerEl.clientWidth - paddingLeft - paddingRight;
      const titleWidth = titleEl.getBoundingClientRect().width;
      const rightColumnWidth = Math.max(0, (contentWidth - titleWidth) / 2);
      const connectorFullWidth = measureEl.getBoundingClientRect().width;
      setShowConnectorLabel(!isTruncated && rightColumnWidth >= connectorFullWidth);
    };
    updateLabelVisibility();
    const observer = new ResizeObserver(updateLabelVisibility);
    observer.observe(headerEl);
    observer.observe(titleEl);
    observer.observe(measureEl);
    return () => observer.disconnect();
  }, [activeSession?.title, activeConnectors.length]);

  useEffect(() => {
    const headerEl = headerRef.current;
    if (!newShellEnabled || !headerEl || typeof ResizeObserver === 'undefined') return;
    const update = () => setCompactHeader(headerEl.clientWidth > 0 && headerEl.clientWidth < THREAD_HEADER_ROW_MIN_PX);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(headerEl);
    return () => observer.disconnect();
  }, [newShellEnabled, activeSession?.id]);

  useEffect(() => {
    if (!isElectron || typeof window === 'undefined' || !window.electronAPI) return;

    const loadConnectors = async () => {
      try {
        const statuses = await window.electronAPI.mcp.getServerStatus();
        const active =
          (
            statuses as Array<{ id: string; name: string; connected: boolean; toolCount: number }>
          )?.filter((s) => s.connected && s.toolCount > 0) || [];
        setActiveConnectors(active);
      } catch (err) {
        console.error('Failed to load MCP connectors:', err);
      }
    };
    loadConnectors();
    const interval = setInterval(loadConnectors, 5000);
    return () => clearInterval(interval);
  }, [isElectron]);

  if (!activeSession) return null;

  const permissionSelector = (
    <PermissionModeSelector
      currentMode={sessionPermissionMode}
      onModeChange={(mode) => {
        useAppStore.getState().updateSession(activeSession.id, { permissionMode: mode });
        useAppStore.getState().setPermissionMode(mode);
        void window.electronAPI?.session?.updateSettings?.(activeSession.id, {
          permissionMode: mode as PermissionMode,
        });
      }}
    />
  );
  const taskModeToggle = (
    <TaskModeToggle
      mode={(activeSession.executionMode as ExecutionMode) ?? 'chat'}
      onChange={(newMode) => {
        // Optimistic local update
        useAppStore.getState().updateSession(activeSession.id, { executionMode: newMode });
        // Persist to DB
        void window.electronAPI?.session?.updateSettings?.(activeSession.id, {
          executionMode: newMode as unknown as 'chat' | 'task',
        });
        // If switching to task mode, auto-enable dontAsk permission mode
        if (newMode === 'task') {
          useAppStore.getState().updateSession(activeSession.id, { permissionMode: 'dontAsk' });
          useAppStore.getState().setPermissionMode('dontAsk');
          void window.electronAPI?.session?.updateSettings?.(activeSession.id, {
            permissionMode: 'dontAsk',
          });
        }
      }}
    />
  );

  // E8 — Fils (new shell): a lighter header. Title, branch, permission, intelligence, companion and
  // voice stay visible; the Result toggle joins them. Context gauge, Yolo, task mode, help and
  // connectors move into « More » (same components, same effects). Budget lives in the E5 status bar,
  // model and mode in the E4 composer.
  if (newShellEnabled) {
    const controls = (
      <div
        className={`flex min-w-0 items-center gap-1.5 ${compactHeader ? 'flex-wrap pb-1' : 'shrink-0'}`}
        data-testid="thread-header-controls"
      >
        <BranchSwitcher sessionId={activeSession.id} />
        {permissionSelector}
        {/* The intelligence bar is one wide row: it scrolls within itself rather than push the column. */}
        <div className="min-w-0 max-w-full overflow-x-auto">
          <SessionIntelligenceBar />
        </div>
        <CompanionThreadToggle
          session={activeSession}
          updateTags={(tags) => updateSessionSettings(activeSession.id, { tags })}
        />
        <VoiceOutputToggle />
      </div>
    );
    const actions = (
      <div className="flex shrink-0 items-center gap-1.5" data-testid="thread-header-actions">
          <ThreadHeaderMore>
            <ContextWindowGauge />
            <YoloModeToggle />
            {taskModeToggle}
            {activeConnectors.length > 0 ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-mcp/15 bg-mcp/8 px-2.5 py-1 text-xs font-medium text-mcp">
                <Plug className="h-3.5 w-3.5" aria-hidden="true" />
                {t('chat.connectorCount', { count: activeConnectors.length })}
              </span>
            ) : null}
            <ScreenHelpButton screenId="work-home" />
          </ThreadHeaderMore>
          <button
            type="button"
            onClick={() => toggleResultPanel(activeSession.id)}
            aria-expanded={resultOpen}
            aria-controls={`result-panel-${activeSession.id}`}
            title={t('result.title')}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${
              resultOpen ? 'bg-accent text-accent-foreground' : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
            }`}
            data-testid="thread-header-result"
          >
            <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
            {t('chatHeader.result')}
          </button>
      </div>
    );
    const title = (
      <h2 ref={titleRef} className="min-w-0 flex-1 truncate text-[15px] font-medium text-text-primary">
        {activeSession.title}
      </h2>
    );
    return (
      <div
        ref={headerRef}
        className="relative min-w-0 max-w-full border-b border-border-muted bg-background/88 px-4 backdrop-blur-md"
        data-testid="thread-header"
        data-layout={compactHeader ? 'compact' : 'row'}
      >
        {compactHeader ? (
          <>
            <div className="flex h-11 items-center gap-2">
              {title}
              {actions}
            </div>
            {controls}
          </>
        ) : (
          <div className="flex h-12 items-center gap-2">
            {title}
            {controls}
            {actions}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={headerRef}
      className="relative h-12 border-b border-border-muted grid grid-cols-[1fr_auto_1fr] items-center px-4 lg:px-8 bg-background/88 backdrop-blur-md"
    >
      <div className="text-[11px] font-medium tracking-[0.08em] uppercase text-text-muted">
        {APP_NAME}
      </div>
      <h2
        ref={titleRef}
        className="text-[15px] font-medium text-text-primary text-center truncate max-w-[40vw] lg:max-w-[32rem]"
      >
        {activeSession.title}
      </h2>
      {activeConnectors.length > 0 && (
        <>
          <div
            ref={connectorMeasureRef}
            aria-hidden="true"
            className="absolute left-0 top-0 -z-10 opacity-0 pointer-events-none"
          >
            <div className="flex items-center gap-2 px-2 py-1 rounded-lg border border-mcp/20">
              <Plug className="w-3.5 h-3.5" />
              <span className="text-xs font-medium whitespace-nowrap">
                {t('chat.connectorCount', { count: activeConnectors.length })}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-mcp/8 border border-mcp/15 justify-self-end">
            <Plug className="w-3.5 h-3.5 text-mcp" />
            <span className="text-xs text-mcp font-medium">
              {showConnectorLabel
                ? t('chat.connectorCount', { count: activeConnectors.length })
                : activeConnectors.length}
            </span>
          </div>
        </>
      )}

      {/* Model switcher and permission mode */}
      <div className="flex items-center gap-1.5 justify-self-end">
        <ScreenHelpButton screenId="work-home" />
        <ContextWindowGauge />
        <LiveBudgetMeter />
        <SessionIntelligenceBar />
        <CompanionThreadToggle
          session={activeSession}
          updateTags={(tags) => updateSessionSettings(activeSession.id, { tags })}
        />
        <YoloModeToggle />
        {permissionSelector}
        {taskModeToggle}
        {activeSessionId && <BranchSwitcher sessionId={activeSessionId} />}
        <VoiceOutputToggle />
      </div>
    </div>
  );
}
