import fs from 'node:fs';
import path from 'node:path';
import { exactPath, restrictionPath } from '../security/path-comparison.js';

// A missing candidate or an inconclusive lookup cannot prove an alias.
// Callers distinguish retirement from proof of identity.
export type EntryMatch = boolean | 'missing' | undefined | Error;

export function compareEntry(candidate: string, source: string): EntryMatch {
  if (candidate === source) return true;
  if (candidate.startsWith('legacy://') || source.startsWith('legacy://')) return false;
  // Folding only identifies neighbors to inspect, never an identity.
  if (!restrictionPath(candidate).same(source)) return false;
  try {
    const left = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (!left) return 'missing';
    const right = fs.lstatSync(source, { bigint: true, throwIfNoEntry: false });
    // The candidate still exists under a different spelling after removal.
    if (!right || left.dev !== right.dev) return false;
    if (left.ino && right.ino) {
      if (left.ino !== right.ino) return false;
      // A shared inode below an ancestor link does not merge two packages.
      // Stop at the filesystem root, including differently cased UNC roots.
      const parent = path.dirname(candidate);
      return parent === candidate || compareEntry(parent, path.dirname(source));
    }
    // Zero is not an identity. A listing can still prove that two different
    // names coexist, including when the spelling differs in a parent directory.
    const parent = path.dirname(candidate);
    const otherParent = path.dirname(source);
    if (path.basename(candidate) !== path.basename(source)) {
      const entries = fs.readdirSync(parent);
      if (entries.includes(path.basename(candidate)) && entries.includes(path.basename(source))) return false;
    }
    if (parent !== candidate && parent !== otherParent) {
      const match = compareEntry(parent, otherParent);
      if (match === false || match instanceof Error) return match;
    }
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return undefined;
}

// Native spelling can settle an inconclusive inode check inside one package.
export function sameNativeFile(a: string, b: string): boolean {
  try {
    return path.dirname(a) === path.dirname(b) && fs.lstatSync(a).isFile() && fs.lstatSync(b).isFile() &&
      exactPath(fs.realpathSync.native(a)).same(fs.realpathSync.native(b));
  } catch {
    return false;
  }
}
