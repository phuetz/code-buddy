import { existsSync } from 'node:fs';
import path from 'node:path';
import { restrictionPath } from './path-comparison.js';
import { realPathOf } from './protected-project-paths.js';

function canonicalDir(dir: string): string {
  // Native expands 8.3 names. realPathOf retries with JS on unsupported volumes.
  try { return realPathOf(dir); } catch { return path.resolve(dir); }
}

/** Pin the actual root, including gitfiles in linked worktrees and submodules. */
function discoveredWorkTree(start: string, ceilings: string[]): string | undefined {
  const stop = new Set(ceilings.map(dir => restrictionPath(dir).key));
  let dir = canonicalDir(start);
  // Like Git, always check the starting directory, even at a ceiling.
  while (true) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir || stop.has(restrictionPath(parent).key)) return undefined;
    dir = parent;
  }
}

/** GitTool and the data inventory only inherit Git's discovery boundary. */
export function isolatedGitEnv(cwd: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const seen = process.platform === 'win32' ? new Set<string>() : undefined;
  let ceiling: string | undefined;
  // Resolve Windows overrides before Node sorts keys for spawn. The last
  // defined spelling wins, even in a worker with case-sensitive process.env.
  for (const key of Object.keys(env).reverse()) {
    const name = seen ? key.toUpperCase() : key;
    if (name === 'GIT_CEILING_DIRECTORIES') ceiling ??= env[key];
    if (env[key] === undefined || name.startsWith('GIT_') || seen?.has(name)) delete env[key];
    else seen?.add(name);
  }
  const ceilings = (ceiling ?? '').split(path.delimiter).filter(path.isAbsolute).map(canonicalDir);
  if (ceilings.length) env.GIT_CEILING_DIRECTORIES = ceilings.join(path.delimiter);
  const workTree = discoveredWorkTree(cwd, ceilings);
  if (workTree) env.GIT_WORK_TREE = workTree;
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}
