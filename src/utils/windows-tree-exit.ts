// Preload before the worker entry point, so even a failed import wakes the
// synchronous caller. Its Worker 'error'/'exit' listeners cannot run in wait().
import { workerData } from 'node:worker_threads';

const { state } = workerData as { state: Int32Array };
process.once('exit', () => {
  // The stop snapshot is already queued. Wake a parent awaiting the final
  // reply as well, without overwriting a completed command.
  if (Atomics.compareExchange(state, 0, 0, 3) === 0 ||
      Atomics.compareExchange(state, 0, 2, 3) === 2) Atomics.notify(state, 0);
});
// A late preload must never let the entry point spawn after cancellation.
if (Atomics.compareExchange(state, 0, -1, 0) !== -1) process.exit(1);
Atomics.notify(state, 0);
