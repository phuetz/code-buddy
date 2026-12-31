/**
 * One run of Cowork's shutdown in a real process: the real `before-quit` handler, the real
 * continuity adapter and the real shared journal. Only Electron and the services that have
 * nothing to do with the journal are stand-ins.
 *
 *   quit <text>   record a turn, then leave
 *   resume        start again, without any new turn
 */
import { registerHooks } from 'node:module';
import type { Session } from '../../src/renderer/types';

const electron = new URL('../mocks/electron.ts', import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'electron' ? { url: electron, shortCircuit: true } : next(specifier, context),
});

const { CoworkCrossChannelContinuity } = await import('../../src/main/companion/cross-channel-continuity');
const { closeCompanionJournal } = await import('../../src/main/companion/companion-shutdown');
const { loadQuitHandler } = await import('../helpers/quit-handler');

// The messaging service never answers: it must not hold the shutdown back.
globalThis.fetch = () => new Promise(() => undefined);
const journal = new CoworkCrossChannelContinuity(async <T>(path: string) =>
  path === 'conversation/cross-channel-bridge.js'
    ? await import('../../../src/conversation/cross-channel-bridge') as T
    : null);

const [mode, text = ''] = process.argv.slice(2);
if (mode === 'resume') {
  await journal.resume();
} else {
  const session = { id: 'session', tags: ['companion'] } as Session;
  const [prepared] = await Promise.all([
    journal.prepare(session, [], text, 'message-1'),
    ...(mode === 'concurrent' ? [journal.prepare(session, [], 'B', 'message-2')] : []),
  ]);
  if (mode === 'concurrent') {
    process.env.CODEBUDDY_CONVERSATION_COWORK_HISTORY = '16';
    await journal.prepare(session, [], 'C', 'message-3');
    prepared.recordAssistant('message-4', 'D');
  }
  if (!prepared.active) throw new Error('the shared journal is not active');
  const nothing = () => undefined;
  const quit = loadQuitHandler({
    app: { quit: () => process.exit(0), exit: (code: number) => process.exit(code), getLocale: () => 'fr' },
    APP_NAME: 'Code Buddy Studio', process, log: nothing, logError: (...parts: unknown[]) => console.log(...parts),
    Notification: class {
      static isSupported = () => true;
      constructor(private readonly options: { body: string }) {}
      show() { console.log(`TOLD ${this.options.body}`); }
    },
    stopAutonomyTicks: nothing, browserOperatorBridge: null, meetingDisplayAudioBroker: { dispose: nothing },
    globalDictationRegistered: false, quickAskAppshotHandles: null, stopNavServer: nothing,
    skillsManager: null, scheduledTaskManager: null, tray: null, liveLauncherBridge: null,
    fleetDiscovery: { stop: nothing }, shutdownFleetBridgeForQuit: async () => 'closed', fleetBridge: null,
    workflowBridge: null, remoteManager: { stop: async () => undefined },
    SandboxSync: { cleanupAllSessions: async () => undefined },
    limaModule: { LimaSync: { cleanupAllSessions: async () => undefined } },
    shutdownSandbox: async () => undefined, voiceBridge: null, clipboardWatcher: null,
    sessionManager: { companionJournal: journal, getMCPManager: () => null, dispose: nothing },
    closeCompanionJournal, closeDatabase: nothing, closeLogFile: nothing, boundQuit: nothing,
    BrowserWindow: { getAllWindows: () => [] },
  });
  await quit({ preventDefault: nothing });
}
