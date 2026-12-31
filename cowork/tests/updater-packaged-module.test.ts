import { ipcMain } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';

const packaged = vi.hoisted(() => ({ updater: undefined as unknown }));

// What Node returns for the real package: `autoUpdater` is a CommonJS getter, absent from the names.
vi.mock('electron-updater', () => ({ default: { get autoUpdater() { return packaged.updater; } } }));
vi.mock('../src/main/window-management', () => ({ getMainWindow: () => null }));
vi.mock('../src/main/utils/logger', () => ({ log: vi.fn(), logError: vi.fn() }));

afterEach(() => { vi.useRealTimers(); });

it('skips the update without a rejected promise, then reads the default export of the package', async () => {
  vi.useFakeTimers();
  vi.spyOn(ipcMain, 'handle').mockImplementation((() => undefined) as typeof ipcMain.handle);
  const { initUpdater } = await import('../src/main/updater');
  await expect(initUpdater()).resolves.toBe(false);
  const updater = { on: vi.fn(), autoDownload: true, autoInstallOnAppQuit: false };
  packaged.updater = updater;
  await expect(initUpdater()).resolves.toBe(true);
  expect(updater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: true });
});
