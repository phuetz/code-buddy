import path from 'node:path';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';

/** Resolve a project-tool argument against the workspace supplied by its caller. */
export function resolveProjectToolPath(input: string, cwd?: string): string {
  const root = cwd ?? process.cwd();
  const resolved = path.resolve(root, input);
  // Standalone callers can supply an absolute path without a workspace context.
  if (cwd !== undefined || !path.isAbsolute(input)) {
    assertWorkspaceFile(resolved, 'read', root);
  }
  return resolved;
}
