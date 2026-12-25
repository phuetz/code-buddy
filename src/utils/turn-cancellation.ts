/**
 * Cancellation signal of the agent turn, visible to everything a tool awaits.
 *
 * A tool may wait long after its dispatch: an approval, a user hook, a review.
 * Passing the signal through each of those signatures leaves gaps, so the tool
 * dispatcher opens this scope and the last step before an effect reads it.
 * Outside a tool dispatch there is no scope, and nothing changes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentWorkspaceScope, runInWorkspaceScope } from '../workspace/session-scope.js';

const scope = new AsyncLocalStorage<AbortSignal>();

export const TURN_CANCELLED_FEEDBACK = 'The turn was cancelled; this operation was not executed.';

export function runWithTurnSignal<T>(signal: AbortSignal | undefined, work: () => T): T {
  return signal ? scope.run(signal, work) : work();
}

/** Same scope for a generator: its body runs in the context of each `next()`. */
export function streamWithTurnSignal<T, R>(
  signal: AbortSignal | undefined,
  stream: AsyncGenerator<T, R, undefined>,
): AsyncGenerator<T, R, undefined> {
  return streamInScope(work => runWithTurnSignal(signal, work), stream);
}

/** Enter an async scope at each step of a generator. */
export async function* streamInScope<T, R>(
  enter: <V>(work: () => V) => V,
  stream: AsyncGenerator<T, R, undefined>,
): AsyncGenerator<T, R, undefined> {
  let finished = false;
  try {
    for (;;) {
      const step = await enter(() => stream.next());
      if (step.done) {
        finished = true;
        return step.value;
      }
      yield step.value;
    }
  } finally {
    // The consumer left early: let the tool release its process and files.
    if (!finished) await enter(() => stream.return(undefined as never));
  }
}

/**
 * For the few places that start work meant to outlive the turn (a schedule, a
 * background delivery). It leaves the workspace of the session too. Without it, timers and promises created there would
 * stay tied to a turn that may be cancelled long before they run.
 *
 * A call without a signal is not such a place: a nested tool call must keep
 * following its turn, so `runWithTurnSignal(undefined, …)` keeps the scope.
 */
export function runDetachedFromTurn<T>(work: () => T): T {
  return runInWorkspaceScope(undefined, () => scope.exit(work));
}

/** Keep the caller's turn and workspace, or their absence, for work another turn may launch. */
export function bindTurnSignal<T>(work: () => T): () => T {
  const signal = scope.getStore();
  const workspace = currentWorkspaceScope();
  return () => runInWorkspaceScope(workspace, () => (signal ? scope.run(signal, work) : scope.exit(work)));
}

export function currentTurnSignal(): AbortSignal | undefined {
  return scope.getStore();
}

export function isTurnCancelled(): boolean {
  return scope.getStore()?.aborted === true;
}
