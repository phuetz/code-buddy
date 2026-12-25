/**
 * Child process for tests/daemon/reliable-service.test.ts.
 *
 * Reproduces the real CLI wiring: `src/index.ts` installs the global graceful
 * shutdown manager (SIGTERM → handlers → process.exit) before any command, and
 * a reliable service then runs in the same process. On SIGTERM the service must
 * finish its own stop (slow drain, cleanup, final state) before the process exits.
 *
 * Usage: node --import tsx reliable-service-signal-owner.ts <state.json> <cleanup-marker>
 * Prints "RUNNING" once the work started.
 */
import fs from 'node:fs';
import { initializeGracefulShutdown } from '../../src/utils/graceful-shutdown.js';
import { ReliableService, runReliableService } from '../../src/daemon/reliable-service.js';

const [statePath, markerPath] = process.argv.slice(2) as [string, string];
initializeGracefulShutdown({ timeoutMs: 30000, forceExitOnTimeout: true, showProgress: false });

const service = new ReliableService({
  name: 'signal-owner-probe',
  statePath,
  notifier: { assertAvailable: async () => {}, send: async () => {} },
});
let finish: () => void = () => {};
const code = await runReliableService({
  service,
  boot: async () => {},
  // The turn holds the event loop the way a pending LLM request would.
  run: () => new Promise<void>((resolve) => {
    const busy = setInterval(() => {}, 1000);
    finish = () => { clearInterval(busy); resolve(); };
    process.stdout.write('RUNNING\n');
  }),
  // A turn that takes a moment to wind down, then a cleanup that takes another.
  requestStop: () => { setTimeout(() => finish(), 300); },
  cleanup: async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.writeFileSync(markerPath, 'cleanup done');
  },
});
process.exit(code);
