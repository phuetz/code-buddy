/**
 * Refus d'écriture partagé par WorkspaceIsolation.validatePath (isolation
 * active, dont apply_patch) et par le repli VFS quand l'isolation est coupée.
 * Lecture toujours autorisée. Le hook sec-default s'appuie sur la même fonction ;
 * il n'est pas la barrière : executeToolByName saute PreToolUse.
 */
import fs from 'node:fs';
import { restrictionPath } from './path-comparison.js';
import { isProtectedUserDataInode, protectedUserDataPaths, USER_DATA_REFUSAL } from './user-data-scope.js';
import {
  getImplementationTestLock,
  implementationTestLockMessage,
  matchesImplementationTestLock,
} from './implementation-test-lock.js';
import {
  isProtectedProjectRelative,
  protectedProjectPathMessage,
  rootForms,
} from './protected-project-paths.js';

export type WriteGuardReason = 'protected_project_path' | 'implementation_test_lock' | 'user_data_protected';

export interface WriteGuardInput {
  resolvedPath: string;
  workspaceRoots: readonly string[];
  access: 'read' | 'write';
  displayPath?: string;
}

function pathExists(candidate: string): boolean {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

export function writeGuardRefusal(input: WriteGuardInput): { error: string; reason: WriteGuardReason } | null {
  if (input.access !== 'write') return null;
  const candidates = rootForms(input.resolvedPath);
  const protectedPaths = protectedUserDataPaths();
  if (candidates.some(isProtectedUserDataInode) ||
      protectedPaths.some(data => candidates.some(candidate => restrictionPath(data).inside(candidate)))) {
    return { reason: 'user_data_protected', error: USER_DATA_REFUSAL };
  }

  // A root can be given under a second name (link, abbreviated Windows name).
  const workspaceRoots = [...new Set(input.workspaceRoots.flatMap(rootForms))];
  for (const candidate of candidates) {
    for (const root of workspaceRoots) {
      const rel = restrictionPath(candidate).relativeTo(root);
      if (rel && isProtectedProjectRelative(rel)) {
        return {
          reason: 'protected_project_path',
          error: protectedProjectPathMessage(input.displayPath ?? rel),
        };
      }
    }
  }

  const lock = getImplementationTestLock();
  if (!lock) return null;
  const lockRoots = lock.roots.length > 0 ? lock.roots : [lock.root];
  for (const candidate of candidates) {
    if (!pathExists(candidate)) continue;
    for (const root of lockRoots) {
      const rel = restrictionPath(candidate).relativeTo(root);
      if (!rel || !matchesImplementationTestLock(rel)) continue;
      return {
        reason: 'implementation_test_lock',
        error: implementationTestLockMessage(rel),
      };
    }
  }
  return null;
}
