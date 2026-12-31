import { useEffect, useRef, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import DockLayout, { LayoutData } from 'rc-dock';
import 'rc-dock/dist/rc-dock.css';
import { useAppStore } from '../store';
import { useActiveSessionId } from '../store/selectors';
import { PanelErrorBoundary } from './PanelErrorBoundary';
import { SplitPaneLayout } from './SplitPaneLayout';
import { WelcomeView } from './WelcomeView';
import { FilePreviewPane } from './FilePreviewPane';

// Lazy load the components used in tabs
import React from 'react';
const ChatView = React.lazy(() => import('./ChatView').then(m => ({ default: m.ChatView })));
const ContextPanel = React.lazy(() => import('./ContextPanel').then(m => ({ default: m.ContextPanel })));
const AutonomyPanel = React.lazy(() => import('./AutonomyPanel').then(m => ({ default: m.AutonomyPanel })));
const ReasoningTraceViewer = React.lazy(() => import('./ReasoningTraceViewer').then(m => ({ default: m.ReasoningTraceViewer })));

function MainPanelFallback() {
  return (
    <div className="flex-1 min-h-0 bg-background px-6 py-6 h-full w-full">
      <div className="h-full rounded-[1.75rem] border border-border-subtle bg-background/70" />
    </div>
  );
}

function ContextPanelFallback() {
  return (
    <div className="w-full h-full border-l border-border-subtle bg-background/60" aria-hidden="true" />
  );
}

function ReactiveChatTab() {
  const activeSessionId = useActiveSessionId();
  // E8: in Fils (new shell) the Result panel is the preview; a split inherited from the old shell
  // (persisted flag) would show a second one beside it.
  const splitPaneEnabled = useAppStore((s) => s.splitPaneEnabled && !s.newShellEnabled);
  if (activeSessionId) {
    return (
      <PanelErrorBoundary name="ChatView" resetKey={activeSessionId} fallback={<MainPanelFallback />}>
        <Suspense fallback={<MainPanelFallback />}>
          {splitPaneEnabled ? <SplitPaneLayout left={<ChatView />} right={<FilePreviewPane inline />} /> : <ChatView />}
        </Suspense>
      </PanelErrorBoundary>
    );
  }
  return <WelcomeView />;
}

function ReactiveContextTab() {
  const activeSessionId = useActiveSessionId();
  if (activeSessionId) {
    return (
      <PanelErrorBoundary name="ContextPanel" resetKey={activeSessionId} fallback={<ContextPanelFallback />}>
        <Suspense fallback={<ContextPanelFallback />}>
          <ContextPanel />
        </Suspense>
      </PanelErrorBoundary>
    );
  }
  return <ContextPanelFallback />;
}

/** Titre d'onglet du dock : un composant, pour suivre la langue active sans reconstruire la disposition. */
function DockTitle({ id, fallback }: { id: 'chat' | 'context' | 'reasoning' | 'autonomy'; fallback: string }) {
  const { t } = useTranslation();
  return <>{t(`dock.tabs.${id}`, fallback)}</>;
}

export function DockWorkspace() {
  const dockRef = useRef<DockLayout>(null);
  const activeSessionId = useActiveSessionId();
  const contextPanelCollapsed = useAppStore((s) => s.contextPanelCollapsed);
  const showReasoningViewer = useAppStore((s) => s.showReasoningViewer);
  const showAutonomyPanel = useAppStore((s) => s.showAutonomyPanel);
  const newShellEnabled = useAppStore((s) => s.newShellEnabled);

  const setShowReasoningViewer = useAppStore((s) => s.setShowReasoningViewer);
  const setShowAutonomyPanel = useAppStore((s) => s.setShowAutonomyPanel);

  // Initial Layout
  const defaultLayout: LayoutData = {
    dockbox: {
      mode: 'horizontal',
      children: [
        {
          id: 'mainPanel',
          // rc-dock sizes are flex weights (default 200): beside Context (300) the conversation got 40 %
          // of the dock — 443 px of 1112 at 1440×900 in Fils, too narrow for the Result panel (E8 recette).
          // Fils gives the conversation the priority; the old shell keeps its proportions until E13.
          ...(newShellEnabled ? { size: 1000 } : {}),
          tabs: [
            {
              id: 'chat',
              title: <DockTitle id="chat" fallback="Chat" />,
              closable: false,
              content: <ReactiveChatTab />,
            }
          ]
        },
        ...(!contextPanelCollapsed && activeSessionId ? [{
          id: 'contextPanel',
          size: 300,
          tabs: [
            {
              id: 'context',
              title: <DockTitle id="context" fallback="Context" />,
              closable: false,
              content: <ReactiveContextTab />
            }
          ]
        }] : [])
      ]
    }
  };

  useEffect(() => {
    if (showReasoningViewer && dockRef.current) {
      if (!dockRef.current.find('reasoning')) {
        dockRef.current.dockMove({
          id: 'reasoning',
          title: <DockTitle id="reasoning" fallback="Reasoning Trace" />,
          closable: true,
          content: (
            <Suspense fallback={<MainPanelFallback />}>
              <ReasoningTraceViewer isOpen={true} onClose={() => setShowReasoningViewer(false)} />
            </Suspense>
          )
        }, 'mainPanel', 'middle');
      }
      setTimeout(() => dockRef.current?.updateTab('reasoning', null, true), 50);
    } else if (!showReasoningViewer && dockRef.current) {
      const tab = dockRef.current.find('reasoning');
      if (tab) {
        // user might have closed it, but if it's still there and state says false, we might want to remove it
        // Or we let the dock drive the state. 
      }
    }
  }, [showReasoningViewer, setShowReasoningViewer]);

  useEffect(() => {
    if (showAutonomyPanel && dockRef.current) {
      if (!dockRef.current.find('autonomy')) {
        dockRef.current.dockMove({
          id: 'autonomy',
          title: <DockTitle id="autonomy" fallback="Autonomy" />,
          closable: true,
          content: (
            <Suspense fallback={<MainPanelFallback />}>
              <AutonomyPanel isOpen={true} onClose={() => setShowAutonomyPanel(false)} />
            </Suspense>
          )
        }, 'mainPanel', 'middle');
      }
      setTimeout(() => dockRef.current?.updateTab('autonomy', null, true), 50);
    }
  }, [showAutonomyPanel, setShowAutonomyPanel]);

  return (
    <div className="w-full h-full rc-dock-theme-dark bg-background [&_.dock-panel]:bg-background [&_.dock-bar]:bg-surface [&_.dock-tab]:bg-surface [&_.dock-tab-active]:bg-surface-hover [&_.dock-ink-bar]:bg-accent text-text-primary relative">
      <DockLayout 
        ref={dockRef} 
        defaultLayout={defaultLayout} 
        style={{ position: 'absolute', inset: 0 }}
      />
    </div>
  );
}
