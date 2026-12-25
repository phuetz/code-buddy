import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Resolve existing directories before deciding whether the session may move. */
export function resolveSessionDirectory(command: string, cwd: string, workspaceRoot: string): { target: string; inside: boolean } {
  const requested = command.trim().substring(3).trim().replace(/^["']|["']$/g, '');
  const root = realpathSync(workspaceRoot);
  const target = realpathSync(resolve(cwd, requested));
  if (!statSync(target).isDirectory()) throw new Error('Cannot change directory: not a directory');
  const child = relative(root, target);
  return { target, inside: child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child) };
}
