import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Segment comparison for already canonical paths (also used for foreign-platform policy tests). */
export function isContainedRelativePath(relative: string, paths: typeof path.posix = path): boolean {
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

/** Resolve existing ancestors physically, including links BEFORE any subsequent `..`.
 * Missing descendants are allowed for create/write; dangling links and other errors fail closed.
 */
export function resolvePhysicalPath(value: string): string {
  if (!value || value.includes('\0')) throw new Error('Invalid path');
  const raw = path.isAbsolute(value) ? value : `${process.cwd()}${path.sep}${value}`;
  const { root } = path.parse(raw);
  let current = root;
  for (const part of raw.slice(root.length).split(process.platform === 'win32' ? /[\\/]+/ : path.sep)) {
    if (!part || part === '.') continue;
    if (part === '..') { current = path.dirname(current); continue; }
    const next = path.join(current, part);
    try {
      // lstat distinguishes a missing component from a dangling symbolic link.
      lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      current = next;
      continue;
    }
    current = realpathSync.native(next);
  }
  return current;
}

export function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
  try {
    return isContainedRelativePath(path.relative(resolvePhysicalPath(rootPath), resolvePhysicalPath(candidatePath)));
  } catch {
    return false;
  }
}
