import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

// Directories an archive may carry that a checkout never tracks.
const generated = new Set(['.git', 'node_modules', 'dist', 'coverage', '_qa', 'tmp', 'target', '.codeexplorer']);

/**
 * Repository-relative files under `scope` (POSIX separators).
 *
 * In a checkout (`.git` file or directory), Git stays the authority: only
 * tracked files, and a Git failure throws instead of reading as "no file".
 * A source archive has no index, so its tree is walked instead.
 */
export function repoFiles(root: string, scope: string): string[] {
  if (existsSync(path.join(root, '.git'))) {
    return execFileSync('git', ['ls-files', '-z', '--', scope], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }).split('\0').filter(Boolean).sort();
  }
  const files: string[] = [];
  const walk = (relative: string): void => {
    const directory = path.join(root, relative);
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!generated.has(entry.name)) walk(name);
      } else if (entry.isFile()) {
        files.push(name);
      }
    }
  };
  const relativeScope = scope.replace(/\/+$/u, '');
  // Git omits the root "./" prefix; archives must return the same paths.
  walk(relativeScope === '.' ? '' : relativeScope);
  return files.sort();
}
