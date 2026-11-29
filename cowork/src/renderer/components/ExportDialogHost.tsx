/**
 * ExportDialogHost — a live home for the `/export` and `/save` slash commands.
 *
 * Those commands dispatch a `cowork:open-export` window event (see commands/slash-command-actions).
 * Its only listener used to live in `Sidebar.tsx`, which the current shell never mounts — so
 * `/export` and `/save` silently did nothing. This tiny always-mounted host re-homes that contract
 * (listener + ExportDialog), so the commands work in both the old and new shells. Renders nothing
 * until an export is requested.
 *
 * E7, reprise 4 : la session à exporter vit dans le store (`exportSessionId`), plus en état local. Une
 * navigation la remet à `null` (`NAVIGATION_RESETS`) : le dialogue ne reste plus par-dessus la
 * destination choisie.
 */
import { useEffect } from 'react';
import { useAppStore } from '../store';
import { ExportDialog } from './ExportDialog';

export function ExportDialogHost() {
  const sessionId = useAppStore((s) => s.exportSessionId);
  const sessionTitle = useAppStore((s) => s.sessions.find((session) => session.id === s.exportSessionId)?.title);

  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (!id) return;
      useAppStore.getState().setExportSessionId(id);
    };
    window.addEventListener('cowork:open-export', open);
    return () => window.removeEventListener('cowork:open-export', open);
  }, []);

  if (!sessionId) return null;
  return (
    <ExportDialog
      sessionId={sessionId}
      sessionTitle={sessionTitle}
      onClose={() => useAppStore.getState().setExportSessionId(null)}
    />
  );
}
