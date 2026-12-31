/**
 * Process-wide record of the server's channel boot.
 *
 * The HTTP server registers configured channels asynchronously after it starts
 * listening. A durable delivery worker must not treat "channel not registered"
 * as a permanent failure before that boot has finished, so it asks here first.
 * Settled means: at least one boot was started and none is still running.
 */
let started = 0;
let pending = 0;
let generation = 0;

/** Marks the start of a channel boot; the returned function ends it (extra calls are ignored). */
export function beginChannelBoot(): () => void {
  started++;
  pending++;
  const owner = generation;
  let done = false;
  return () => {
    if (done || owner !== generation) return;
    done = true;
    pending--;
  };
}

export function channelBootSettled(): boolean {
  return started > 0 && pending === 0;
}

/** Test helper: forget every boot of this process. */
export function resetChannelBootStateForTests(): void {
  started = 0;
  pending = 0;
  generation++;
}
