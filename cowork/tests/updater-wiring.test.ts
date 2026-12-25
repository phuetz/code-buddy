import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';

const fakeUpdater = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    listeners,
    autoDownload: true,
    autoInstallOnAppQuit: false,
    checkForUpdates: vi.fn(async () => null),
    checkForUpdatesAndNotify: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => []),
    quitAndInstall: vi.fn(),
    on: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
      listeners.set(event, callback);
    }),
  };
});

const fakeWindow = vi.hoisted(() => ({
  isDestroyed: () => false,
  webContents: { send: vi.fn() },
}));

vi.mock('electron-updater', () => ({ autoUpdater: fakeUpdater }));
vi.mock('../src/main/window-management', () => ({ getMainWindow: () => fakeWindow }));
vi.mock('../src/main/utils/logger', () => ({ log: vi.fn(), logError: vi.fn() }));

const indexPath = path.resolve(process.cwd(), 'src/main/index.ts');

describe('Cowork auto-updater wiring', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();

  beforeEach(() => {
    vi.useFakeTimers();
    handlers.clear();
    vi.spyOn(ipcMain, 'handle').mockImplementation(((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }) as typeof ipcMain.handle);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('serves the banner: update.* handlers, server-event pushes, download on demand', async () => {
    const { initUpdater } = await import('../src/main/updater');

    await expect(initUpdater()).resolves.toBe(true);

    expect([...handlers.keys()].sort()).toEqual(['update.check', 'update.download', 'update.install']);
    expect(fakeUpdater.autoDownload).toBe(false);
    expect(fakeUpdater.autoInstallOnAppQuit).toBe(true);

    fakeUpdater.listeners.get('update-available')?.({ version: '9.9.9', releaseNotes: 'notes' });
    fakeUpdater.listeners.get('download-progress')?.({ percent: 42 });
    fakeUpdater.listeners.get('update-downloaded')?.({ version: '9.9.9' });
    expect(fakeWindow.webContents.send.mock.calls).toEqual([
      [
        'server-event',
        {
          type: 'update.available',
          payload: { available: true, version: '9.9.9', releaseNotes: 'notes', downloaded: false },
        },
      ],
      ['server-event', { type: 'update.progress', payload: { percent: 42 } }],
      ['server-event', { type: 'update.downloaded', payload: { available: true, version: '9.9.9', downloaded: true } }],
    ]);

    await handlers.get('update.download')?.();
    expect(fakeUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    await handlers.get('update.install')?.();
    expect(fakeUpdater.quitAndInstall).toHaveBeenCalledTimes(1);

    expect(fakeUpdater.checkForUpdates).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(fakeUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(fakeUpdater.checkForUpdatesAndNotify).not.toHaveBeenCalled();
  });

  it('is started by the main process for packaged builds only', () => {
    const source = fs.readFileSync(indexPath, 'utf8');
    const gate = source.match(/if \(app\.isPackaged && !isE2E\) \{[\s\S]*?\n {4}}/)?.[0] || '';

    expect(source).toContain("import { initUpdater } from './updater';");
    expect(gate).toContain('initUpdater()');
    expect(source).not.toContain('checkForUpdatesAndNotify');
  });
});
