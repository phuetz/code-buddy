import { expect, it, vi } from 'vitest';
import { loadQuitHandler } from './helpers/quit-handler';

// Run the registered callback and its real cleanup sequence without starting Electron.
function register(dev: boolean, failures: string[], overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const step = (name: string) => (...args: unknown[]) => {
    calls.push(args.length && typeof args[0] !== 'object' ? `${name}(${String(args[0])})` : name);
    if (failures.includes(name)) throw new Error(name);
  };
  const logError = vi.fn();
  const quit = loadQuitHandler({
    process: { env: { VITE_DEV_SERVER_URL: dev ? 'dev' : undefined } },
    app: { quit: step('quit'), exit: step('exit'), getLocale: () => 'fr' }, log: vi.fn(), logError,
    APP_NAME: 'test', Notification: class { static isSupported = () => false; },
    stopAutonomyTicks: step('ticks'), browserOperatorBridge: { dispose: step('browser') },
    meetingDisplayAudioBroker: { dispose: step('audio') }, globalDictationRegistered: true,
    globalShortcut: { unregister: () => step('shortcut')() }, GLOBAL_DICTATION_ACCELERATOR: 'test',
    quickAskAppshotHandles: { dispose: step('capture') }, stopNavServer: step('navigation'),
    skillsManager: { stopStorageMonitoring: step('storage') }, scheduledTaskManager: { stop: step('tasks') },
    tray: { destroy: step('tray') }, liveLauncherBridge: { shutdown: step('launcher') },
    fleetDiscovery: { stop: step('discovery') }, shutdownFleetBridgeForQuit: step('fleet'), fleetBridge: {},
    workflowBridge: { shutdown: step('workflow') }, remoteManager: { stop: step('remote') },
    SandboxSync: { cleanupAllSessions: step('wsl') }, limaModule: { LimaSync: { cleanupAllSessions: step('lima') } },
    shutdownSandbox: step('sandbox'), voiceBridge: null, clipboardWatcher: null,
    sessionManager: {
      companionJournal: { prepareToClose: () => { step('keep')(); return 0; } },
      getMCPManager: () => null, dispose: step('sessions'),
    },
    closeCompanionJournal: async () => step('journal')(),
    closeDatabase: step('database'), closeLogFile: step('log'),
    BrowserWindow: { getAllWindows: () => [] },
    // As if Electron had stayed alive after `app.quit()`.
    boundQuit: (exit: () => void) => { step('bound')(); exit(); },
    ...overrides,
  });
  return { calls, logError, quit, event: { preventDefault: step('prevent') } };
}

it.each([false, true])('logs independent failures and still finishes every quit step (dev=%s)', async dev => {
  const failures = ['browser', 'audio', 'shortcut', 'capture', 'navigation', 'tray', 'sessions', 'database'];
  const { calls, logError, quit, event } = register(dev, failures);
  await quit(event);
  // Before anything that could fail or take time, and again once the sessions are closed.
  expect(calls[0]).toBe('keep');
  expect(calls.lastIndexOf('keep')).toBeGreaterThan(calls.indexOf('sessions'));
  for (const name of failures) {
    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: name }));
  }
  expect(calls).toEqual(expect.arrayContaining(['ticks', 'launcher', 'discovery', 'fleet', 'workflow', 'log']));
  if (dev) expect(calls).not.toContain('prevent');
  else {
    expect(calls).toContain('prevent');
    expect(calls).toContain('sandbox');
    expect(calls.slice(-4)).toEqual(['log', 'bound', 'exit(0)', 'quit']);
  }
  const done = [...calls];
  await quit(event);
  expect(calls).toEqual(done);
});

it('continues from WSL to Lima and prevents a second quit during cleanup', async () => {
  const { calls, logError, quit, event } = register(false, ['wsl']);
  const pending = quit(event);
  await quit(event);
  await pending;
  expect(calls.filter(name => name === 'prevent')).toHaveLength(2);
  expect(calls.filter(name => name === 'ticks')).toHaveLength(1);
  expect(logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'wsl' }));
  expect(calls).toContain('lima');
  expect(calls.slice(-5)).toEqual(['database', 'log', 'bound', 'exit(0)', 'quit']);
});

it('closes the database only once the shared journal is closed', async () => {
  let written = () => undefined as void;
  const { calls, quit, event } = register(false, [], {
    closeCompanionJournal: () => new Promise<void>((resolve) => {
      written = () => { calls.push('written'); resolve(); };
    }),
  });
  const pending = quit(event);
  await vi.waitFor(() => expect(calls).toContain('sandbox'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).not.toContain('database');
  written();
  await pending;
  expect(calls.indexOf('written')).toBeLessThan(calls.indexOf('database'));
  expect(calls.at(-1)).toBe('quit');
});

it.each([false, true])('warns and records the last exposed count before leaving (dev=%s)', async dev => {
  const show = vi.fn();
  const { quit, event, logError } = register(dev, [], {
    Notification: class {
      static isSupported = () => true;
      constructor(readonly options: { body: string }) {}
      show() { show(this.options.body); }
    },
    sessionManager: {
      companionJournal: { prepareToClose: vi.fn().mockReturnValueOnce(0).mockReturnValue(2) },
      getMCPManager: () => null, dispose: vi.fn(),
    },
  });
  await quit(event);
  expect(logError).toHaveBeenCalledWith(expect.stringContaining('2 companion turn(s) neither written nor kept'));
  expect(show).toHaveBeenCalledWith(expect.stringContaining('enregistrer 2 message(s)'));
});

it('uses a dialog for unsaved turns when notifications are unavailable', async () => {
  const showMessageBox = vi.fn(async () => ({}));
  const { quit, event } = register(false, [], {
    dialog: { showMessageBox },
    sessionManager: {
      companionJournal: { prepareToClose: () => 1 },
      getMCPManager: () => null, dispose: vi.fn(),
    },
  });
  await quit(event);
  expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
    message: expect.stringContaining('enregistrer 1 message(s)'),
  }));
});
