import { setTimeout as delay } from 'node:timers/promises';

const stopping = new WeakMap();

export async function waitForOwnedProcessReady(child, probe, { timeoutMs = 20000, pollMs = 100 } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Owned service exited before becoming ready.');
    if (await probe()) return;
    await delay(pollMs);
  }
  throw new Error('Owned service readiness timed out.');
}

export async function stopOwnedProcesses(children, graceMs = 3000) {
  for (const child of [...children].reverse()) await stopOwnedProcess(child, graceMs);
}

// Let Electron stop its renderer/GPU children itself. Signalling the whole
// group first kills its services while the browser is still using them.
export function stopOwnedProcess(child, graceMs = 3000) {
  let pending = stopping.get(child);
  if (!pending) {
    pending = terminateOwnedProcess(child, graceMs);
    stopping.set(child, pending);
  }
  return pending;
}

async function terminateOwnedProcess(child, graceMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.kill('SIGTERM');
  await Promise.race([closed, delay(graceMs)]);
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    await Promise.race([closed, delay(1000)]);
  }
}
