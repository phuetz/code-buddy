import fs from 'node:fs';
import path from 'node:path';
import { exactPath, restrictionPath } from './path-comparison.js';
import { canonicalViaExistingAncestor, pathSpelling, relativeInsideRoot } from './protected-project-paths.js';
import { checkSecretFileAccess, formatSecretRefusal, getHomeCredentialRoots, isSecretFileReadAllowedByOperator } from './secret-files.js';
import { writeGuardRefusal } from './write-guard.js';

/** Both the spelling and the filesystem target must belong to the workspace. */
export function workspaceFileRefusal(file: string, access: 'read' | 'write', workspaceRoot = process.cwd()): string | null {
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(root, file);
  // A write must pass the read rule too, then its own: the operator's read
  // permission opens nothing to writing.
  let secret = checkSecretFileAccess(resolved, 'read');
  if (!secret.secret && access === 'write') secret = checkSecretFileAccess(resolved, 'write');
  if (secret.secret) return formatSecretRefusal(resolved, secret);
  const canonical = canonicalViaExistingAncestor(resolved);
  const canonicalRoot = canonicalViaExistingAncestor(root);
  const spelling = pathSpelling(resolved);
  const rootSpelling = pathSpelling(root);
  const relative = relativeInsideRoot(rootSpelling, spelling);
  if (!canonical || !canonicalRoot || relative === null || relativeInsideRoot(canonicalRoot, canonical) === null) {
    return 'File access refused: path must be within the workspace';
  }
  // The operator's read permission never opens these folders to writing.
  if (!(access === 'read' && isSecretFileReadAllowedByOperator()) && getHomeCredentialRoots().some(credentialRoot => restrictionPath(canonical).relativeTo(credentialRoot) !== null)) {
    return 'File access refused: home credential directory';
  }
  if (access === 'read') {
    try {
      const stat = fs.lstatSync(canonical);
      if (stat.isFile() && stat.nlink > 1) return 'File read refused: hard link';
      if (!stat.isFile() && !stat.isDirectory()) return 'File read refused: expected a regular file or directory';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (access === 'write') {
    const refusal = writeGuardRefusal({ resolvedPath: resolved, workspaceRoots: [root], access });
    if (refusal) return refusal.error;
    let current = resolved;
    // The checked relative name bounds the number of parents, even if a
    // link changes during the walk or a volume spells the root differently.
    const depth = relative ? relative.split('/').length : 0;
    for (let level = 0; level < depth; level++) {
      const parent = path.dirname(current);
      if (parent === current) return 'File access refused: path must be within the workspace';
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return 'File write refused: symbolic or hard link';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      current = parent;
    }
    if (!exactPath(pathSpelling(current)).same(rootSpelling)) return 'File access refused: path must be within the workspace';
  }
  return null;
}

export function assertWorkspaceFile(file: string, access: 'read' | 'write', root = process.cwd()): void {
  const refusal = workspaceFileRefusal(file, access, root);
  if (refusal) throw new Error(refusal);
}

/** Archive sources are a tree of regular files/directories, with no link aliases. */
export function assertWorkspaceReadTree(file: string, root = process.cwd()): void {
  // Read what was checked: a relative source belongs to `root`, not to the cwd.
  const source = path.resolve(root, file);
  assertWorkspaceFile(source, 'read', root);
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) throw new Error('Archive source refused: symbolic or hard link');
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(source)) assertWorkspaceReadTree(path.join(source, name), root);
  } else if (!stat.isFile()) {
    throw new Error('Archive source must be a regular file or directory');
  }
}
