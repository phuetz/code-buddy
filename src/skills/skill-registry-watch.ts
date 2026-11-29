/**
 * Watcher pause hooks for skill uninstall.
 *
 * Lives outside `registry.ts` and `hub.ts` so uninstall can wait for watcher
 * handles without a registry ↔ hub import cycle. The registry binds the real
 * hooks when its module loads; before that, pause is a no-op (no registry
 * instance exists yet, same as the previous null singleton).
 */

type PauseWatching = () => () => void;

let pauseWatching: PauseWatching = () => () => {};
let pendingWatcherCloses: Set<Promise<void>> = new Set();

export function bindSkillRegistryWatch(hooks: {
  pause: PauseWatching;
  pending: Set<Promise<void>>;
}): void {
  pauseWatching = hooks.pause;
  pendingWatcherCloses = hooks.pending;
}

/** Do not create a registry just to remove an installed package. */
export function pauseSkillRegistryWatching(): () => void {
  return pauseWatching();
}

/**
 * Wait until every closed watcher released its operating-system handle.
 *
 * Windows refuses to remove a directory that still carries a change
 * notification handle, and `watcher.close()` only starts that release: the
 * 'close' event is emitted on the next tick while libuv frees the handle in a
 * later loop phase. Callers that remove a watched directory must await this
 * before the removal, otherwise the first `rm` attempt races the release.
 */
export async function awaitSkillRegistryWatchersClosed(): Promise<void> {
  const pending = [...pendingWatcherCloses];
  pendingWatcherCloses.clear();
  await Promise.all(pending);
  // libuv runs handle close callbacks after the check phase: two turns of the
  // loop are enough for the descriptor to be gone, on every platform.
  await new Promise<void>(resolve => { setImmediate(resolve); });
  await new Promise<void>(resolve => { setImmediate(resolve); });
}
