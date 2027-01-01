import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import bundled from '../config/data/user-data-scope.json' with { type: 'json' };
import { exactPath, restrictionPath } from './path-comparison.js';
import { createPathLookup, realPathOf } from './protected-project-paths.js';
import { gitNullDevice, withGitSafety } from '../utils/git-safety.js';
import { isolatedGitEnv } from './git-environment.js';
import { operatorOnlyEnvValue, USER_DATA_SCAN_LIMIT_ENV } from './operator-env-snapshot.js';

export interface UserDataScope {
  root: string;
  paths: readonly string[];
  dataInodes?: ReadonlySet<string>;
}
const storage = new AsyncLocalStorage<UserDataScope>();
// The scan already records both spellings. Only external lists need expansion.
// Never resolve the entire project again for each attempted write.
const scannedPaths = new WeakSet<readonly string[]>();
const DATA_EXTENSIONS = new Set(['.txt', '.csv', '.tsv', '.jsonl', '.ndjson', '.db', '.sqlite', '.sqlite3', '.xls', '.xlsx', '.ods', '.doc', '.docx', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.mp3', '.wav', '.mp4']);
const scopeDefaults = z.object({
  scanLimit: z.number().int().positive(),
  skipDirectories: z.array(z.string().min(1)).min(1),
}).strict().parse(bundled);
// Dependency, build and tool directories: never user data, and a package
// manager must stay able to rewrite them inside the sandbox.
const SKIP_DIRECTORIES = new Set(scopeDefaults.skipDirectories);
export { USER_DATA_SCAN_LIMIT_ENV };
const GIT_PATHSPEC_BATCH = 200;

/** Entries examined before a coding turn fails closed; an invalid override keeps the bundled limit. */
export function userDataScanLimit(env: NodeJS.ProcessEnv = process.env): number {
  const captured = env === process.env ? operatorOnlyEnvValue(USER_DATA_SCAN_LIMIT_ENV) : null;
  const raw = (captured === null ? env.CODEBUDDY_USER_DATA_SCAN_LIMIT : captured)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return scopeDefaults.scanLimit;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : scopeDefaults.scanLimit;
}
const SOURCE_NAME = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|c|cpp|cs|php|sh)\b/i;

/** A code implementation is distinct from a direct request to edit a data file. */
export function isCodingDataScope(query: string): boolean {
  const text = query.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // A literal command supplied by the user is an execution request, not an
  // instruction to implement the command whose arguments happen to say "add".
  if (/^\s*(?:(?:run|execute|lance)\s+)?(?:node(?:js)?|python3?|ruby|bash|sh)\s/i.test(text)
    && !/\b(?:doit|should|implement\w*)\b/i.test(text)) return false;
  return /\b(?:ajout\w*|corrig\w*|cre\w*|implement\w*|refactor\w*|fix\w*|add|write|build|edit|update|change|patch|repair|modifi\w*)\b/i.test(text)
    && (SOURCE_NAME.test(text) || /\b(?:code|script|fonction|function)\b|\bnpm\s+test\b|\bnode:test\b|\b(?:un|des|a)\s+tests?\b/i.test(text));
}

export function createUserDataScope(root: string, query: string): UserDataScope {
  const inherited = storage.getStore();
  if (!isCodingDataScope(query)) return inherited ?? { root: path.resolve(root), paths: [] };
  const resolved = realPathOf(root);
  const home = path.resolve(os.homedir());
  if (restrictionPath(resolved).same(path.parse(resolved).root) || restrictionPath(resolved).same(home) ||
    (fs.existsSync(home) && restrictionPath(resolved).same(realPathOf(home)))) {
    throw new Error('User data protection requires a project directory, not HOME or a filesystem root.');
  }
  const files: Array<{ file: string; inode: string; data: boolean }> = [];
  const limit = userDataScanLimit();
  let visited = 0;
  function count(): void {
    if (++visited > limit) {
      throw new Error(`User data protection: project scan limit exceeded (${limit} entries); narrow the working directory or raise ${USER_DATA_SCAN_LIMIT_ENV}.`);
    }
  }
  function visitFile(file: string, name: string): void {
    let canonical: string;
    try { canonical = realPathOf(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (!exactPath(canonical).inside(resolved)) {
      // This list also supplies read-only mounts. Never mount a sibling
      // or silently drop a file previously considered protected.
      if (restrictionPath(canonical).inside(resolved)) {
        throw new Error('User data protection: ambiguous project boundary.');
      }
      return;
    }
    const stat = fs.statSync(canonical, { bigint: true });
    if (!stat.isFile()) return;
    const inode = inodeKey(stat);
    files.push({ file, inode, data: isDataName(name) });
    if (canonical !== file) files.push({ file: canonical, inode, data: DATA_EXTENSIONS.has(path.extname(file).toLowerCase()) });
  }
  function walk(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      count();
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) walk(file);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        visitFile(file, entry.name);
      }
    }
  }
  /** Git can list a whole directory for a gitlink or an embedded repository. */
  function visitListed(relative: string): void {
    const file = path.join(resolved, relative);
    count();
    let entry: fs.Stats;
    try { entry = fs.lstatSync(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (entry.isDirectory()) walk(file);
    else if (entry.isFile() || entry.isSymbolicLink()) visitFile(file, path.basename(relative));
  }
  if (!scanGitWorkTree(resolved, visitListed)) {
    files.length = 0;
    visited = 0;
    walk(resolved);
  }
  const dataInodes = new Set(inherited?.dataInodes);
  for (const file of files) {
    if (file.data) dataInodes.add(file.inode);
  }
  const paths = [...new Set([...protectedUserDataPaths(), ...files.filter(file => dataInodes.has(file.inode)).map(file => file.file)])];
  scannedPaths.add(paths);
  return { root: resolved, paths, dataInodes };
}

function inodeKey(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

/** Check the current identity even for paths omitted from the initial scan. */
export function isProtectedUserDataInode(file: string): boolean {
  const inodes = storage.getStore()?.dataInodes;
  if (!inodes?.size) return false;
  try {
    const stat = fs.statSync(file, { bigint: true });
    return stat.isFile() && inodes.has(inodeKey(stat));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** Native read-only mounts cover paths individually, so every hard link must be accounted for. */
export function hasUncoveredUserDataLinks(): boolean {
  const scope = storage.getStore();
  if (!scope?.paths.length) return false;
  const byInode = new Map<string, { paths: Set<string>; links: bigint }>();
  try {
    for (const file of scope.paths) {
      const canonical = realPathOf(file);
      const stat = fs.statSync(canonical, { bigint: true });
      if (!stat.isFile()) return true;
      const inode = inodeKey(stat);
      const entry = byInode.get(inode) ?? { paths: new Set<string>(), links: stat.nlink };
      entry.paths.add(restrictionPath(canonical).key);
      if (stat.nlink > entry.links) entry.links = stat.nlink;
      byInode.set(inode, entry);
    }
  } catch {
    return true;
  }
  for (const inode of scope.dataInodes ?? []) {
    if (!byInode.has(inode)) return true;
  }
  return [...byInode.values()].some(entry => entry.links > BigInt(entry.paths.size));
}

function isDataName(name: string): boolean {
  return DATA_EXTENSIONS.has(path.extname(name).toLowerCase()) && !['requirements.txt', 'CMakeLists.txt'].includes(name);
}

function insideSkippedDirectory(relative: string): boolean {
  return relative.split('/').some(segment => SKIP_DIRECTORIES.has(segment));
}

/** NUL-separated `git ls-files` output, or null when the root is not a usable Git work tree. */
function gitListFiles(root: string, args: readonly string[]): string[] | null {
  const env = isolatedGitEnv(root);
  env.GIT_OPTIONAL_LOCKS = '0';
  try {
    const output = execFileSync('git', withGitSafety([
      '-c', `core.excludesFile=${gitNullDevice()}`, '--literal-pathspecs', 'ls-files', '-z', ...args,
    ], []), {
      cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024, timeout: 30_000, windowsHide: true,
    });
    if (output && !output.endsWith('\0')) return null;
    return output ? output.slice(0, -1).split('\0') : [];
  } catch {
    return null;
  }
}

/**
 * Enumerate a Git work tree without visiting what Git ignores. Tracked and
 * untracked files are listed individually to retain nested ignore rules. Ignored
 * entries are not examined, except ignored data files, which stay protected:
 * a `.gitignore` often hides exactly the user's private data. Files excluded
 * only by core.excludesFile or its XDG default count towards the untracked scan.
 * Returns false when Git cannot list the root, so the caller walks the whole
 * tree instead.
 */
function scanGitWorkTree(root: string, visit: (relative: string) => void): boolean {
  const tracked = gitListFiles(root, ['--cached']);
  if (!tracked) return false;
  const untracked = gitListFiles(root, ['--others', '--exclude-standard']);
  // --no-empty-directory can omit an ignored child under a non-ignored parent
  // when listing ignored directories, even when the child contains data.
  const ignored = gitListFiles(root, ['--others', '--ignored', '--exclude-standard', '--directory']);
  if (!untracked || !ignored) return false;
  for (const relative of [...new Set(tracked)]) {
    if (!insideSkippedDirectory(relative)) visit(relative);
  }
  for (const entry of untracked) {
    const relative = entry.replace(/\/$/, '');
    if (relative && !insideSkippedDirectory(relative)) visit(relative);
  }
  const ignoredDirectories: string[] = [];
  for (const entry of ignored) {
    const relative = entry.replace(/\/$/, '');
    if (insideSkippedDirectory(relative)) continue;
    if (entry.endsWith('/') || !relative) ignoredDirectories.push(relative || '.');
    else if (isDataName(path.posix.basename(relative))) visit(relative);
  }
  for (let index = 0; index < ignoredDirectories.length; index += GIT_PATHSPEC_BATCH) {
    const batch = ignoredDirectories.slice(index, index + GIT_PATHSPEC_BATCH);
    const listed = gitListFiles(root, ['--others', '--ignored', '--exclude-standard', '--', ...batch]);
    if (!listed) return false;
    for (const entry of listed) {
      // Git stops at embedded repositories even without --directory.
      const relative = entry.replace(/\/$/, '');
      if (relative && !insideSkippedDirectory(relative) &&
          (entry.endsWith('/') || isDataName(path.posix.basename(relative)))) visit(relative);
    }
  }
  return true;
}

export function hasProtectedUserData(): boolean {
  return Boolean(storage.getStore()?.paths.length);
}

export function protectedUserDataPaths(): readonly string[] {
  const paths = storage.getStore()?.paths;
  if (!paths || !paths.length) return [];
  return scannedPaths.has(paths) ? paths : [...new Set(paths.flatMap(createPathLookup().forms))];
}
export function withUserDataScope<T>(scope: UserDataScope, action: () => T): T { return storage.run(scope, action); }

export function bindUserDataScope<T>(scope: UserDataScope, iterator: AsyncGenerator<T, void, unknown>): AsyncGenerator<T, void, unknown> {
  return {
    next(...args) { return withUserDataScope(scope, () => iterator.next(...args)); },
    return(value) { return withUserDataScope(scope, () => iterator.return(value)); },
    throw(error) { return withUserDataScope(scope, () => iterator.throw(error)); },
    [Symbol.asyncIterator]() { return this; },
    async [Symbol.asyncDispose]() { await withUserDataScope(scope, () => iterator.return()); },
  };
}

export const USER_DATA_REFUSAL = 'USER_DATA_PROTECTED: existing user data is read-only during this coding task. Verify on temporary fixtures or disposable copies; do not retry outside the sandbox.';

// Only these mutation/execute paths enforce the scoped VFS or OS mounts.
// Other executors (plugins, raw test runners, code_exec, MCP) must not provide
// an accidental host-write escape. Curated read-only tools remain available.
const CONFINED_DATA_TOOLS = new Set([
  'bash', 'shell_exec', 'shell', 'view_file', 'file_read', 'search', 'tool_search',
  'restore_context', 'create_file', 'str_replace_editor', 'str_replace',
  'apply_patch', 'multi_edit', 'edit_file', 'plan', 'todo', 'flag_inconsistent_test',
]);
export function userDataToolRefusal(name: string, readOnly = false): { success: false; error: string } | null {
  if (!hasProtectedUserData() || readOnly || CONFINED_DATA_TOOLS.has(name)) return null;
  return { success: false, error: `${USER_DATA_REFUSAL} Tool ${name} has no enforced data confinement; use bash for execution.` };
}
