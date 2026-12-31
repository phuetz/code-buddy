/**
 * Workspace boundary for writes issued by an agent the MCP server constructed.
 * Relative targets resolve against the server workspace, not the process cwd.
 */
import path from 'node:path';
import { canonicalViaExistingAncestor } from '../security/protected-project-paths.js';

/** Real form of `target`, a dangling symlink followed to its target (audit 2026-10-21, n° 14). */
function resolveExisting(target: string): string | null {
  return canonicalViaExistingAncestor(path.resolve(target));
}

export function pathIsInsideWorkspace(root: string, target: string): boolean {
  const realRoot = resolveExisting(root);
  const realTarget = resolveExisting(target);
  // A symlink loop or unreadable link cannot be proven inside: refuse.
  if (realRoot === null || realTarget === null) return false;
  const relative = path.relative(realRoot, realTarget);
  if (relative === '') return true;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(relative)) return false;
  return true;
}

/** True when `raw` stays inside `root` after resolution (absolute or relative). */
export function isConfinedTarget(root: string, raw: string): boolean {
  return pathIsInsideWorkspace(root, path.resolve(root, raw));
}
