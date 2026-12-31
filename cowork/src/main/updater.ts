/**
 * Auto-Updater Module
 *
 * Initializes electron-updater for app updates and feeds the renderer's
 * UpdateNotification banner (`server-event` → `update.*`). The user downloads
 * and restarts from the banner through the `update.*` IPC handlers below.
 */
import { ipcMain } from 'electron';
import { log, logError } from './utils/logger';
import { getMainWindow } from './window-management';

type Updater = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates: () => Promise<unknown>;
  downloadUpdate: () => Promise<unknown>;
  quitAndInstall: () => void;
  on: (event: string, callback: (...args: never[]) => void) => unknown;
};

let autoUpdater: Updater | null = null;

function sendToCurrentWindow(event: unknown): void {
  const window = getMainWindow();
  if (window && !window.isDestroyed()) window.webContents.send('server-event', event);
}

/**
 * Initialize the auto-updater. Call once after app.whenReady(), packaged builds only.
 * Resolves to false when electron-updater cannot be loaded.
 */
export async function initUpdater(): Promise<boolean> {
  if (autoUpdater) return true;
  let updater: Updater;
  try {
    // CommonJS getter: in the packaged app Node exposes it only on the default export.
    const loaded = (await import('electron-updater')) as { autoUpdater?: unknown; default?: { autoUpdater?: unknown } };
    const found = ('autoUpdater' in loaded ? loaded.autoUpdater : undefined) ?? loaded.default?.autoUpdater;
    if (!found) throw new Error('electron-updater exposes no autoUpdater');
    updater = found as Updater;
  } catch (err) {
    log('[Updater] electron-updater not available, skipping auto-update:', err);
    return false;
  }
  autoUpdater = updater;

  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;

  updater.on('update-available', (info: { version?: string; releaseNotes?: unknown }) => {
    log('[Updater] Update available:', info.version);
    sendToCurrentWindow({
      type: 'update.available',
      payload: {
        available: true,
        version: info.version,
        releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
        downloaded: false,
      },
    });
  });

  updater.on('download-progress', (progress: { percent?: number }) => {
    sendToCurrentWindow({
      type: 'update.progress',
      payload: { percent: progress.percent || 0 },
    });
  });

  updater.on('update-downloaded', (info: { version?: string }) => {
    log('[Updater] Update downloaded:', info.version);
    sendToCurrentWindow({
      type: 'update.downloaded',
      payload: {
        available: true,
        version: info.version,
        downloaded: true,
      },
    });
  });

  updater.on('error', (err: Error) => {
    logError('[Updater] Error:', err);
  });

  // Register IPC handlers (exposed by the preload as electronAPI.update.*)
  ipcMain.handle('update.check', async () => {
    try {
      return await updater.checkForUpdates();
    } catch (err) {
      logError('[Updater] Check failed:', err);
      return null;
    }
  });

  ipcMain.handle('update.download', async () => {
    try {
      await updater.downloadUpdate();
    } catch (err) {
      logError('[Updater] Download failed:', err);
    }
  });

  ipcMain.handle('update.install', () => {
    updater.quitAndInstall();
  });

  // Check for updates on startup (after 5 seconds)
  setTimeout(() => {
    updater.checkForUpdates().catch((err: unknown) => {
      log('[Updater] Update check failed:', err);
    });
  }, 5000);

  log('[Updater] Initialized');
  return true;
}
