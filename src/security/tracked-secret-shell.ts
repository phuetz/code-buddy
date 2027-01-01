import { importedHostRefusal } from './imported-skill-host.js';
import { TOOL_ALIASES } from '../tools/registry/tool-alias-map.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { GIT_FILTER_QUERY, gitFilterNames, gitNullDevice, withGitSafety } from '../utils/git-safety.js';
import { restrictionPath } from './path-comparison.js';
import { realPathOf } from './protected-project-paths.js';
import { classifySecretPath, scanTrackedNames, toolsWithoutCommandExecution } from './secret-files.js';

const protectedRepo = 'TRACKED_SECRET: shell execution refused because this workspace tracks a classified credential.';
export const unknownRepo = 'GIT_INVENTORY_UNVERIFIED: shell execution refused because Git metadata could not be inspected safely.';

/** Three short Git reads. A loaded Windows machine took 6 s: past the delay, the shell stays refused. */
const GIT_INVENTORY_TIMEOUT_MS = 20_000;

export function repositoryRoots(directories: string[]): Set<string> {
  const repos = new Set<string>();
  const visited = new Set<string>();
  for (const directory of new Set(directories)) {
    // execute_code may create a new working directory. Inspect its nearest
    // existing ancestor, failing closed on an unreadable or dangling link.
    let base = path.resolve(directory);
    while (!fs.lstatSync(base, { throwIfNoEntry: false })) {
      const parent = path.dirname(base);
      if (parent === base) throw new Error('missing filesystem root');
      base = parent;
    }
    let current = realPathOf(base);
    while (!visited.has(current)) {
      visited.add(current);
      const metadata = path.join(current, '.git');
      const entry = fs.lstatSync(metadata, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) throw new Error('symlinked Git metadata');
      // An empty mountpoint has no Git metadata. Keep looking for its owning repository.
      if (entry && (!entry.isDirectory() || fs.readdirSync(metadata).length > 0)) {
        repos.add(current);
        break;
      }
      // A bare repository (or a cwd inside the object store) has no worktree index to certify.
      if (fs.lstatSync(path.join(current, 'HEAD'), { throwIfNoEntry: false }) &&
          fs.lstatSync(path.join(current, 'objects'), { throwIfNoEntry: false })) throw new Error('bare repository');
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return repos;
}

/** Async tools and synchronous hooks differ only in how they perform the two Git reads. */
export function* trackedInventory(
  cwd: string, extraRoots: string[],
  executableCandidates: typeof import('../utils/command-exists.js').executableCandidates,
): Generator<{ git: string; args: string[]; options: {
  cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; windowsHide: boolean; encoding: 'utf8';
} }, string | undefined, string> {
  const repos = repositoryRoots([cwd, process.cwd(), ...extraRoots]);
  if (!repos.size) return undefined;
  // npm can prepend project-controlled node_modules/.bin to PATH. Never run that Git to certify a repo.
  const token = process.platform === 'win32' ? 'git.exe' : 'git';
  const candidates = executableCandidates(token, cwd, process.env).filter(path.isAbsolute);
  const git = candidates.find(candidate => {
    try {
      const real = realPathOf(candidate);
      fs.accessSync(real, fs.constants.X_OK);
      return fs.statSync(real).isFile() && [...repos].every(repo =>
        !restrictionPath(candidate).inside(repo) && !restrictionPath(real).inside(repo));
    } catch { return false; }
  });
  if (!git) return unknownRepo;
  const env = {
    PATH: path.dirname(git), SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: gitNullDevice(), GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  const names = (stdout: string) => {
    if (stdout && !stdout.endsWith('\0')) throw new Error('incomplete Git inventory');
    return stdout ? stdout.slice(0, -1).split('\0') : [];
  };
  for (const repo of repos) {
    const read = (args: readonly string[], filters: string[] = []) => ({
      git, args: withGitSafety(['--git-dir', path.join(repo, '.git'), '--work-tree', repo, ...args], filters),
      options: { cwd: repo, env, timeout: GIT_INVENTORY_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' as const },
    });
    const index = names(yield read(['ls-files', '--stage', '-z']));
    const blocked = scanTrackedNames(repo, classified => {
      for (const record of index) {
        const split = record.indexOf('\t');
        if (split < 0) throw new Error('invalid Git index record');
        const name = record.slice(split + 1);
        if (classified(name) || (record.startsWith('120000 ') && classifySecretPath(name, repo).secret)) return true;
        // A gitlink exposes another repository with an independent index and history.
        if (record.startsWith('160000 ')) throw new Error('nested Git object store');
      }
      return false;
    });
    if (blocked) return protectedRepo;
    // A staged deletion or rename leaves the old name readable from HEAD.
    const filters = gitFilterNames(yield read(GIT_FILTER_QUERY));
    const deleted = names(yield read(['diff', '--cached', '--name-only', '--diff-filter=D', '--no-renames', '-z', '--'], filters));
    if (deleted.length && scanTrackedNames(repo, classified => deleted.some(classified))) return protectedRepo;
  }
  return undefined;
}

/** No user command, content, repository executable or Git diagnostic enters this decision or its output. */
export async function trackedSecretShellRefusal(cwd: string): Promise<string | undefined> {
  try {
    // Loading a tool's schema must not initialize the workspace or its process launcher.
    const [{ getWorkspaceIsolation }, { getNativeSandboxAdditionalPaths }] = await Promise.all([
      import('../workspace/workspace-isolation.js'), import('./native-sandbox.js'),
    ]);
    const { executableCandidates } = await import('../utils/command-exists.js');
    const workspace = getWorkspaceIsolation();
    const inventory = trackedInventory(cwd, [workspace.getActiveWorkspaceRoot(),
      ...workspace.getConfig().additionalAllowedPaths, ...getNativeSandboxAdditionalPaths()], executableCandidates);
    const run = promisify(execFile);
    let step = inventory.next();
    while (!step.done) {
      const { git, args, options } = step.value;
      step = inventory.next((await run(git, args, options)).stdout);
    }
    return step.value;
  } catch {
    return unknownRepo;
  }
}

/** Command launchers use this at the effective working directory before starting a child. */
export async function refuseTrackedSecretExecution(cwd = process.cwd()) {
  return importedHostRefusal() ?? await trackedRepoRefusal(cwd) ?? importedHostRefusal();
}

async function trackedRepoRefusal(cwd = process.cwd()) {
  const error = await trackedSecretShellRefusal(cwd);
  return error ? { success: false as const, error } : undefined;
}

/** A new tool or alias gets no implicit right to execute code in a classified project. */
export async function trackedSecretToolRefusal(name: string, cwd?: string) {
  const primary = Object.hasOwn(TOOL_ALIASES, name) ? TOOL_ALIASES[name] : name;
  if (primary && toolsWithoutCommandExecution.has(primary)) return;
  return trackedRepoRefusal(cwd);
}
