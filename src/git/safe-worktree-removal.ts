/** Non-destructive cleanup, inspired by Codex worktree safeguards (Apache-2.0).
 * Independent implementation: ignored files count as local data, too.
 */
import { execFileSync } from 'child_process';
import { withGitSafety } from '../utils/git-safety.js';
import * as fs from 'fs';
import path from 'path';

function canonical(value: string): string {
  // Git for Windows can report a long path even when the caller used an 8.3 alias.
  return fs.realpathSync.native(path.resolve(value));
}

/** Throws on missing evidence, any local data, or failed Git removal.
 * Callers must retain their session/branch on failure. There is no force path.
 */
export function removeWorktreeSafely(repoRoot: string, targetPath: string): void {
  const root = canonical(repoRoot);
  const target = canonical(targetPath);
  const cwd = canonical(process.cwd());
  if (target === root || cwd === target || cwd.startsWith(target + path.sep)) {
    throw new Error('Cannot remove the current or controlling worktree');
  }
  const git = (args: string[], directory = root): string => execFileSync('git', withGitSafety(args, directory), {
    cwd: directory, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 4 * 1024 * 1024,
  });
  const listed = git(['worktree', 'list', '--porcelain', '-z']);
  const registered = listed.split('\0').filter(entry => entry.startsWith('worktree '))
    .map(entry => canonical(entry.slice('worktree '.length)));
  if (!registered.includes(target)) throw new Error('Worktree does not belong to the controlling repository');
  const status = git(['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], target);
  if (status.trim()) throw new Error('Worktree contains modified, untracked or ignored files; kept for recovery');
  // Git rechecks tracked/untracked data at removal time. It refuses locked
  // worktrees as well. Never fall back to recursive filesystem deletion.
  git(['worktree', 'remove', '--', target]);
}

/** Move a retained worktree without discarding its files, index or commits.
 * The archive remains registered with Git; no force/reset/clean is permitted.
 */
export function archiveWorktreeSafely(repoRoot: string, targetPath: string, archivePath: string): string {
  const root = canonical(repoRoot);
  const target = canonical(targetPath);
  const cwd = canonical(process.cwd());
  const destination = path.join(canonical(path.dirname(archivePath)), path.basename(archivePath));
  if (target === root || cwd === target || cwd.startsWith(target + path.sep)) {
    throw new Error('Cannot archive the current or controlling worktree');
  }
  if (destination === root || destination.startsWith(root + path.sep)
    || destination === target || destination.startsWith(target + path.sep)) {
    throw new Error('Archive must be outside the controlling and retained worktrees');
  }
  try {
    fs.lstatSync(destination);
    throw new Error('Archive destination already exists');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const git = (args: string[]): string => execFileSync('git', withGitSafety(args, root), {
    cwd: root, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 4 * 1024 * 1024,
  });
  const listed = git(['worktree', 'list', '--porcelain', '-z']);
  const registered = listed.split('\0').filter(entry => entry.startsWith('worktree '))
    .map(entry => canonical(entry.slice('worktree '.length)));
  if (!registered.includes(target)) throw new Error('Worktree does not belong to the controlling repository');
  git(['worktree', 'move', '--', target, destination]);
  return destination;
}
