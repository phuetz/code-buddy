/**
 * Chemins du projet courant que les outils d'édition ne doivent pas modifier :
 * `.git/` (y compris un segment `.git` et un fichier gitfile) et, seulement,
 * `.codebuddy/hooks.json` plus `.codebuddy/settings.json`.
 * Le reste de `.codebuddy/` (mémoire, `/init`) reste inscriptible.
 */
import fs from 'node:fs';
import { getConfiguredCodeBuddyHome } from '../utils/codebuddy-home.js';
import path from 'node:path';
import { exactPath, restrictionPath } from './path-comparison.js';

/** Exact containment of already resolved names. Never use path.relative for a Windows boundary. */
export function relativeInsideRoot(root: string, candidate: string, platform: NodeJS.Platform = process.platform): string | null {
  return exactPath(candidate, platform).relativeTo(root);
}

/** True when a workspace-relative posix path is a protected project path. */
export function isProtectedProjectRelative(relPosix: string): boolean {
  const parts = relPosix.split(/[/\\]/).filter(Boolean).map((part) => restrictionPath(part).key);
  if (parts.includes(restrictionPath('.git').key)) return true;
  const joined = parts.join('/');
  return joined === restrictionPath('.codebuddy/hooks.json').key
    || joined === restrictionPath('.codebuddy/settings.json').key;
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
  return resolveAncestor(resolvedPath, realPath, entryExists);
}

type Resolve = (target: string) => string | null;

function resolveAncestor(resolvedPath: string, realPath: (target: string) => string, exists: (target: string) => boolean): string | null {
  let current = path.resolve(resolvedPath);
  for (let hops = 0; hops <= MAX_SYMLINK_HOPS; hops++) {
    let ancestor = current;
    while (!exists(ancestor)) {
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

function formsOf(root: string, resolve: Resolve): string[] {
  const lexical = path.resolve(root);
  const canonical = resolve(lexical);
  return canonical && canonical !== lexical ? [lexical, canonical] : [lexical];
}

export function rootForms(root: string): string[] {
  return formsOf(root, canonicalViaExistingAncestor);
}

/** Share resolutions only within one synchronous decision, never across calls. */
export function createPathLookup() {
  function once<T>(read: (file: string) => T) {
    const seen = new Map<string, T>();
    return (file: string) => {
      if (!seen.has(file)) seen.set(file, read(file));
      return seen.get(file)!;
    };
  }
  const exists = once(entryExists);
  const real = once(realPathOf);
  const canonical = once((file: string) => resolveAncestor(file, real, exists));
  const js = once((file: string) => fs.realpathSync(file));
  const spelling = once((file: string) => spellingOf(file, canonical, name => resolveAncestor(name, js, exists)));
  const forms = (file: string) => formsOf(file, canonical);
  // A raw POSIX spelling can occur in shell text even on a different drive.
  const blockedForms = (file: string) => path.isAbsolute(file) ? [...new Set([file, ...forms(file)])] : [file];
  return { canonical, spelling, forms, blockedForms };
}

/** Keep the link itself. Only expand names below the last junction. */
function spellingOf(target: string, resolve: Resolve,
  former: Resolve = name => canonicalViaExistingAncestor(name, fs.realpathSync)): string {
  const lexical = path.resolve(target);
  const real = resolve(lexical);
  if (!real || real === lexical) return lexical;
  const js = former(lexical);
  if (!js || js === real) return lexical;
  if (js === lexical) {
    // Only a drive letter may change case. Resolving the root would also
    // merge SUBST and mapped network drives with their destinations.
    const drive = path.parse(lexical).root;
    const nativeDrive = path.parse(real).root;
    const letter = /^[A-Za-z]:\\$/;
    const sameLetter = letter.test(drive) && letter.test(nativeDrive) && drive.toUpperCase() === nativeDrive.toUpperCase();
    return exactPath(nativeDrive).same(drive) || sameLetter ? real : lexical;
  }
  if (path.sep !== '\\') return lexical;
  for (let dir = lexical; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    try {
      if (!fs.lstatSync(dir).isSymbolicLink()) continue;
      const base = resolve(dir);
      if (!base || !exactPath(real).inside(base)) return lexical;
      const suffix = path.relative(base, real);
      return suffix && path.relative(dir, lexical).split(path.sep).length === suffix.split(path.sep).length
        ? path.join(dir, suffix) : lexical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return lexical;
    }
  }
  return lexical;
}

export function pathSpelling(target: string): string {
  return spellingOf(target, canonicalViaExistingAncestor);
}

/** Bind both relative navigation and destination, using the disk's exact case. */
export function approvalDirectory(cwd: string) {
  const lookup = createPathLookup();
  return { spelling: lookup.spelling(cwd), destination: lookup.canonical(cwd) };
}

/** Backslashes are literal filename characters on POSIX. */
export function patternPath(value: string): string {
  return path.sep === '\\' ? value.replace(/\\/g, '/') : value;
}

/** Resolve the fixed directory before a glob, never the wildcard suffix. */
export function canonicalPathPattern(
  pattern: string,
  resolve: (prefix: string) => string | null = canonicalViaExistingAncestor,
): string | null {
  if (path.sep === '\\') pattern = pattern.replace(/\//g, '\\');
  const wildcard = pattern.search(/[*?{]/);
  if (wildcard < 0) return resolve(pattern);
  const prefix = pattern.slice(0, wildcard);
  const cut = prefix.lastIndexOf(path.sep) + 1;
  const directory = resolve(prefix.slice(0, cut) || '.');
  return directory && path.join(directory, pattern.slice(cut));
}

/**
 * A restriction may match either spelling. A grant (including an exception
 * to a refusal) needs the lexical name and the real destination together.
 */
export function matchesPathPattern(
  target: string, pattern: string, root: string, restricts: boolean,
  matches: (file: string, rule: string) => boolean,
  lookup = createPathLookup(),
): boolean {
  const file = path.resolve(root, target);
  const rule = path.resolve(root, pattern);
  const lexical = matches(file, rule);
  if (restricts && lexical) return true;
  if (!restricts && !lexical) return false;
  const realFile = lookup.canonical(file);
  const realRule = canonicalPathPattern(rule, lookup.canonical);
  if (restricts) {
    return Boolean((realRule && matches(file, realRule)) ||
      (realFile && (matches(realFile, rule) || (realRule && matches(realFile, realRule)))));
  }
  // Resolving a link in the rule itself must not move a grant outside
  // its lexical directory. Only spelling aliases may move that boundary.
  if (!realFile || !realRule || !matches(realFile, realRule)) return false;
  // Rebase just the trusted project root. A link inside it must never move
  // the boundary, even when it is part of the fixed prefix of the rule.
  const base = path.resolve(root);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  let anchored = rule;
  if (rule.startsWith(prefix) || rule === base) {
    const realRoot = lookup.canonical(base);
    if (!realRoot || !exactPath(realFile).inside(realRoot)) return false;
    anchored = path.resolve(realRoot, rule.slice(prefix.length));
  }
  const boundary = canonicalPathPattern(anchored, lookup.spelling);
  return boundary !== null && matches(realFile, boundary);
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
