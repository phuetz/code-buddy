import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');

// Exercise the registered callbacks without starting Electron or opening URLs.
function navigation() {
  const openExternal = vi.fn();
  const on = vi.fn();
  const setWindowOpenHandler = vi.fn();
  const handle = vi.fn();
  const guard = main.match(/function isAllowedExternalUrl\([\s\S]*?\n}/)?.[0] ?? '';
  const handlers = main.slice(main.indexOf('const allowedOrigins = new Set'), main.indexOf(
    '\n  });', main.indexOf("mainWindow.webContents.on('will-navigate'")) + 6);
  const ipc = main.match(/ipcMain\.handle\('shell\.openExternal'[\s\S]*?\n}\);/)?.[0];
  runInNewContext(stripTypeScriptTypes([guard, handlers, ipc].join('\n')), {
    URL, process: { env: {} }, shell: { openExternal }, ipcMain: { handle }, logWarn: vi.fn(),
    mainWindow: { webContents: { on, setWindowOpenHandler } },
    localPathFromFileUrl: () => 'local', localPathFromAppUrlPathname: () => null,
    revealFileInFolder: vi.fn(),
  });
  return { openExternal, open: setWindowOpenHandler.mock.calls[0]![0],
    navigate: on.mock.calls[0]![1], ipc: handle.mock.calls[0]![1] };
}

it.each(['smb://host/share', 'file:///local', 'custom:local', 'invalid'])(
  'never sends %s to the system opener', async url => {
    const { openExternal, open, navigate, ipc } = navigation();
    const preventDefault = vi.fn();
    const result = open({ url });
    navigate({ preventDefault }, url);
    await ipc({}, url);
    expect(openExternal).not.toHaveBeenCalled();
    expect(result.action).toBe('deny');
    expect(preventDefault).toHaveBeenCalled();
  },
);

it.each(['https://example.test', 'HTTP://example.test', 'mailto:local@example.test'])(
  'allows %s at the three entry points', async url => {
    const { openExternal, open, navigate, ipc } = navigation();
    open({ url });
    navigate({ preventDefault: vi.fn() }, url);
    await ipc({}, url);
    expect(openExternal.mock.calls).toEqual([[url], [url], [url]]);
  },
);
