/**
 * Chemins du projet courant que les outils d'édition ne doivent pas modifier :
 * `.git/` (y compris un segment `.git` et un fichier gitfile) et, seulement,
 * `.codebuddy/hooks.json` plus `.codebuddy/settings.json`.
 * Le reste de `.codebuddy/` (mémoire, `/init`) reste inscriptible.
 */
import fs from 'node:fs';
import { getConfiguredCodeBuddyHome } from '../utils/codebuddy-home.js';
import path from 'node:path';
import { foldPathCase, isPathInside, pathForPlatform } from './path-comparison.js';

/**
 * Posix path of `candidate` below `root`, '' for the root itself, null outside.
 * Segments are counted, not compared: `path.relative` ignores that macOS folds
 * case, and answered "outside" for `/Projet/.git` seen from `/projet`.
 */
export function relativeInsideRoot(root: string, candidate: string, platform: NodeJS.Platform = process.platform): string | null {
  const paths = pathForPlatform(platform);
  const rootAbs = paths.resolve(root);
  const candAbs = paths.resolve(candidate);
  if (!isPathInside(candAbs, rootAbs, platform)) return null;
  const segments = (value: string): string[] => value.split(paths.sep).filter(Boolean);
  return segments(candAbs).slice(segments(rootAbs).length).join('/');
}

/** True when a workspace-relative posix path is a protected project path. */
export function isProtectedProjectRelative(relPosix: string): boolean {
  const parts = relPosix.split(/[/\\]/).filter(Boolean).map((part) => foldPathCase(part));
  if (parts.includes(foldPathCase('.git'))) return true;
  const joined = parts.join('/');
  return joined === foldPathCase('.codebuddy/hooks.json')
    || joined === foldPathCase('.codebuddy/settings.json');
}

/** True when a directory entry exists, even a dangling symlink (`existsSync` follows links). */
function entryExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Real spelling of an existing path. On Windows an entry can carry a second,
 * abbreviated name; only the native call returns the full one, the JavaScript
 * one keeps the spelling it was given. The latter still serves on the volumes
 * where the native call fails.
 */
export function realPathOf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return fs.realpathSync(target);
  }
}

/**
 * Lexical path plus its form through the nearest existing real ancestor.
 *
 * The nearest ancestor is found with `lstat`, so a dangling symlink counts as
 * an existing entry: its target is followed with `readlink` and the walk starts
 * again from there (audit 2026-10-21, finding 14). Otherwise a write to
 * `workspace/link` validated `workspace/link` while the write itself created
 * the link's target outside the workspace. Returns null for a symlink loop or
 * an unreadable link. `realPath` lets a caller ask for the spelling recorded by
 * earlier Windows versions; links are followed the same way.
 */
export function canonicalViaExistingAncestor(
  resolvedPath: string,
  realPath: (target: string) => string = realPathOf,
): string | null {
  let current = path.resolve(resolvedPath);
  for (let hops = 0; hops <= MAX_SYMLINK_HOPS; hops++) {
    let ancestor = current;
    while (!entryExists(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return null;
      ancestor = parent;
    }
    const suffix = path.relative(ancestor, current);
    try {
      const realAncestor = realPath(ancestor);
      return suffix ? path.resolve(realAncestor, suffix) : realAncestor;
    } catch {
      // The entry exists but does not resolve: a dangling symlink (or a loop).
      let target: string;
      try {
        target = fs.readlinkSync(ancestor);
      } catch {
        return null;
      }
      const followed = path.resolve(path.dirname(ancestor), target);
      current = suffix ? path.resolve(followed, suffix) : followed;
    }
  }
  return null;
}

/** Lexical path plus its canonical form, deduplicated. */
export function rootForms(root: string): string[] {
  const lexical = path.resolve(root);
  const canonical = canonicalViaExistingAncestor(lexical);
  return canonical && canonical !== lexical ? [lexical, canonical] : [lexical];
}

export function protectedProjectPathMessage(display: string): string {
  return `Refusé : « ${display} » est protégé. Les outils d'édition ne peuvent pas modifier .git/ ni .codebuddy/hooks.json ni .codebuddy/settings.json du projet. (sec-default)`;
}

/** Resolve even a future profile through its nearest existing ancestor. */
export function sandboxProfilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const profile = getConfiguredCodeBuddyHome(env);
  if (!profile) return undefined;
  const target = canonicalViaExistingAncestor(profile);
  if (!target) throw new Error('Cannot resolve sandbox profile');
  return target;
}
