/**
 * Path / contract-scope helpers shared by the agentic-coding runner and
 * its sibling modules (edit-proposal-producer, verification-loop, ...).
 *
 * Extracted from agentic-coding-runner.ts to break the
 * `agentic-coding-runner → edit-proposal-producer → agentic-coding-runner`
 * import cycle (Phase-2 circular-dep cleanup, 2026-05-29) and to start
 * decomposing the 8.4K-LOC god file. Keep this module dependency-free of any
 * runner/sibling module so it never re-introduces a cycle.
 */
import * as path from 'node:path';
import { realpath, stat } from 'node:fs/promises';

/** Normalize a git-reported path: trim, forward-slashes, strip surrounding quotes. */
export function normalizeGitPath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^"|"$/g, '');
}

/** Canonicalize aliases without collapsing traversal or accepting absolute paths. */
export function normalizeScopePath(value: string): string {
  const normalized = normalizeGitPath(value);
  if (normalized.startsWith('/')) return normalized;
  return normalized.split('/').filter(segment => segment && segment !== '.').join('/');
}

/** Accept only bounded paths. Check the original spelling before resolving it. */
export function isSafeScopePath(value: string): boolean {
  const normalized = normalizeScopePath(value);
  return Boolean(normalized) && !normalized.startsWith('/') && !/^[A-Za-z]:/.test(normalized)
    && !normalized.includes('\0') && !normalized.includes('*') && normalized !== '...'
    && !normalized.split('/').includes('..');
}

/** True when `filePath` falls inside one of the contract's allowed path scopes. */
export function isPathAllowedByContract(filePath: string, allowedPaths: string[]): boolean {
  if (!isSafeScopePath(filePath)) return false;
  const normalizedPath = normalizeScopePath(filePath);
  return allowedPaths.some((scope) => {
    if (!isSafeScopePath(scope)) return false;
    const normalizedScope = normalizeScopePath(scope);
    if (normalizedScope.endsWith('/...')) return normalizedPath.startsWith(normalizedScope.slice(0, -3));
    return normalizedPath === normalizedScope || normalizedPath.startsWith(`${normalizedScope}/`);
  });
}

/** Resolve a bounded relative path against the repository. */
export function resolveRepoPath(repo: string, filePath: string): { path?: string; reason?: string } {
  if (!isSafeScopePath(filePath)) return { reason: `invalid repository-relative path: ${filePath}` };
  const resolved = path.resolve(repo, normalizeScopePath(filePath));
  const relative = path.relative(repo, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { reason: `path escapes repository: ${filePath}` };
  }
  return { path: resolved };
}

/** Resolve an existing target and enforce the scope on its real path too. */
export async function resolveScopedFile(
  repo: string,
  file: string,
  allowedPaths: string[],
): Promise<{ real: string; relative: string }> {
  if (!isPathAllowedByContract(file, allowedPaths)) throw new Error(`path is outside allowedPaths: ${file}`);
  const resolved = resolveRepoPath(repo, file);
  if (!resolved.path) throw new Error(resolved.reason);
  const root = await realpath(repo);
  const real = await realpath(resolved.path);
  const relative = path.relative(root, real).split(path.sep).join('/');
  if (!isPathAllowedByContract(relative, allowedPaths)) throw new Error('real target is outside the allowed paths');
  return { real, relative };
}

/**
 * Existing files and directories where a search may start, relative to the
 * repository. A scope whose real path is not itself in the scopes is left out.
 */
export async function resolveScopeRoots(repo: string, allowedPaths: string[]): Promise<string[]> {
  const root = await realpath(repo);
  const roots = new Set<string>();
  for (const scope of allowedPaths) {
    if (!isSafeScopePath(scope)) continue;
    const base = normalizeScopePath(scope).replace(/\/\.\.\.$/, '');
    const resolved = resolveRepoPath(root, base);
    if (!resolved.path) continue;
    try {
      const real = await realpath(resolved.path);
      const relative = path.relative(root, real).split(path.sep).join('/');
      // `docs/...` covers what `docs` contains, not a file named `docs`.
      // No file system accepts so long a name: only a scope on the directory matches it.
      const probe = (await stat(real)).isDirectory() ? `${relative}/${'x'.repeat(256)}` : relative;
      if (isPathAllowedByContract(probe, allowedPaths)) roots.add(relative);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return [...roots];
}

/** True when both names lead to the same directory, links included. */
export async function isSameDirectory(first: string, second: string): Promise<boolean> {
  const real = (directory: string) => realpath(directory).catch(() => path.resolve(directory));
  return await real(first) === await real(second);
}
