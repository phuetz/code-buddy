/**
 * Workspace of the running session, visible to everything a tool awaits. Only
 * the storage lives here, so that `turn-cancellation` can leave it without
 * loading the isolation rules. Only `WorkspaceIsolation` builds a scope; others
 * may leave it, or give back the one they found.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface WorkspaceScope {
  workspaceRoot: string;
  /** Directory relative paths start from, inside the workspace. */
  cwd: string;
  /** Both forms of the root: as written, and as resolved through links. */
  allowedRoots: readonly string[];
  /** The workspace is not the host directory: the host is then outside it. */
  replacesHost: boolean;
}

const storage = new AsyncLocalStorage<WorkspaceScope>();

export function currentWorkspaceScope(): WorkspaceScope | undefined {
  return storage.getStore();
}

export function runInWorkspaceScope<T>(scope: WorkspaceScope | undefined, work: () => T): T {
  return scope ? storage.run(scope, work) : storage.exit(work);
}
