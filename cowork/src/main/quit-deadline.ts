import { logErrorSync } from './utils/logger';

/** Time left to Electron, once the cleanup is over, to close its windows and leave. */
export const QUIT_GRACE_MS = 5_000;

/**
 * Seen on a Mac: the cleanup ends, `app.quit()` is called, and the process stays alive.
 * After the grace, name what is still active and leave without asking the windows.
 *
 * Not covered: a main thread that no longer answers (a native module that blocks, an endless
 * loop). This timer cannot run then, and the person has to force the application to quit.
 * No outside program does it instead: it would only know a process number, which the system
 * may give to another process between the check and the signal.
 */
export function boundQuit(
  exit: () => void,
  describe: () => string = () => process.getActiveResourcesInfo().join(', '),
  graceMs = QUIT_GRACE_MS,
): void {
  setTimeout(() => {
    logErrorSync(`[App] Still alive ${graceMs} ms after the cleanup, leaving now. Active: ${describe()}`);
    exit();
  }, graceMs).unref();
}
