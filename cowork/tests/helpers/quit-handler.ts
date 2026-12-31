import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

const main = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8');

export type QuitHandler = (event: { preventDefault(): void }) => Promise<void>;

/** The registered `before-quit` callback and its real cleanup sequence, without starting Electron. */
export function loadQuitHandler(context: Record<string, unknown> & { app: Record<string, unknown> }): QuitHandler {
  const cleanup = main.slice(main.indexOf('function withTimeout<'), main.indexOf('// Handle app quit - window-all-closed'))
    .replace("await import('./sandbox/lima-sync')", 'limaModule');
  const start = main.indexOf("app.on('before-quit'");
  let handler: QuitHandler | undefined;
  context.app.on = (_name: string, callback: QuitHandler) => { handler = callback; };
  runInNewContext(stripTypeScriptTypes(cleanup + main.slice(start, main.indexOf('// IPC Handlers', start))), {
    setTimeout, clearTimeout, isCleaningUp: false, cleanupFinished: false, lastWindowClosed: false, ...context,
  });
  return handler!;
}
