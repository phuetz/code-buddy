/** Starts a tool of the project on files of the project, without a shell. */
import { execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { executableCandidates, executableSearch, isExecutableFile } from '../utils/command-exists.js';
import { spawnTimed, stopTimedOutChild } from '../utils/child-timeout.js';
import { assertHostLaunch, importedHostRefusal } from './imported-skill-host.js';
import { GIT_FILTER_QUERY, gitFilterNames, withGitSafety } from '../utils/git-safety.js';
import { sanitizeEnvVars } from './env-blocklist.js';
import { exactPath, restrictionPath } from './path-comparison.js';
import { isProtectedProjectRelative, realPathOf, relativeInsideRoot } from './protected-project-paths.js';
import { ShellEnvPolicy } from './shell-env-policy.js';
import { repositoryRoots, trackedSecretShellRefusal } from './tracked-secret-shell.js';

const MAX_OUTPUT = 20 * 1024 * 1024;

/**
 * Real absolute path of an existing file of the project. A tool cannot read it
 * as an option, and no link leads it outside. A folder could contain such links.
 */
export function projectFile(directory: string, file: string, folders = false): string {
  const root = realPathOf(directory);
  const target = realPathOf(path.resolve(root, file));
  const relative = relativeInsideRoot(root, target);
  const stat = fs.statSync(target);
  if (relative === null || isProtectedProjectRelative(relative) || !(stat.isFile() || (folders && stat.isDirectory()))) {
    throw new Error('Only a file of the project is accepted: ' + file);
  }
  return target;
}

/** The project, and the Git repository around it. */
function projectRoots(root: string): string[] {
  return [root, ...repositoryRoots([root])];
}

/** Each place on the way to a file: every link, by its real folder, then the file itself. */
function wayTo(file: string): string[] {
  const way: string[] = [];
  let rest = path.resolve(file);
  for (let links = 0; links <= 40; links++) {
    const { root } = path.parse(rest);
    const parts = rest.slice(root.length).split(path.sep).filter(Boolean);
    const index = parts.findIndex((_, i) => fs.lstatSync(path.join(root, ...parts.slice(0, i + 1))).isSymbolicLink());
    if (index < 0) return [...way, realPathOf(rest)];
    const folder = realPathOf(path.join(root, ...parts.slice(0, index)));
    const link = path.join(folder, parts[index]!);
    way.push(link);
    rest = path.join(path.resolve(folder, fs.readlinkSync(link)), ...parts.slice(index + 1));
  }
  throw new Error('Too many links: ' + file);
}

/**
 * The only rule for a program or a folder of PATH: no step of the way to it is
 * in the project or its repository, which could change that step. What cannot
 * be read is refused.
 */
function isOutside(file: string, roots: string[]): boolean {
  try {
    return path.isAbsolute(file) && wayTo(file).every(step => roots.every(root => !restrictionPath(step).inside(root)));
  } catch {
    return false;
  }
}

/** An active environment needs positive evidence. A case sibling or a read error is insufficient. */
function isProjectFolder(folder: string, roots: string[]): boolean {
  try {
    return path.isAbsolute(folder) && wayTo(folder).some(step => roots.some(root => exactPath(step).inside(root)));
  } catch {
    return false;
  }
}

/**
 * The folders of PATH which the repository does not control. npm adds
 * node_modules/.bin. The programs of the virtual environment which the person
 * activated are the exception, also when it is in the project.
 */
function toolPath(roots: string[]): string[] {
  const active = [process.env.VIRTUAL_ENV, process.env.CONDA_PREFIX].flatMap(home => home && path.isAbsolute(home)
    ? ['bin', 'Scripts', 'Library/bin'].map(name => path.join(home, name)).filter(folder => fs.existsSync(folder)).map(realPathOf) : []);
  return executableSearch(process.env).searchPath.split(path.delimiter).filter(folder =>
    isOutside(folder, roots) || (path.isAbsolute(folder) && fs.existsSync(folder) && active.includes(realPathOf(folder))))
    .map(folder => path.resolve(folder));
}

/**
 * The filtered environment of a tool. "#!/usr/bin/env node" also searches PATH.
 * GIT_* and NPM_CONFIG_* of the parent process could choose another repository,
 * configuration or shell.
 */
export function projectToolEnv(directory: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = sanitizeEnvVars(new ShellEnvPolicy().buildEnv() as Record<string, string>);
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  // An empty PATH means the current folder.
  const folders = toolPath(projectRoots(realPathOf(directory)));
  return { ...env, ...(folders.length > 0 ? { PATH: folders.join(path.delimiter) } : {}), ...extra };
}

/** The absolute path of a program which the repository does not control. */
function findProgram(name: string, root: string): string {
  const roots = projectRoots(root);
  const folders = toolPath(roots);
  const found = executableCandidates(name, root, { PATHEXT: executableSearch(process.env).extensions, PATH: folders.join(path.delimiter) })
    .find(candidate => path.isAbsolute(candidate) && isExecutableFile(candidate) &&
      // The programs of the active environment are links, or files of the project.
      (isOutside(candidate, roots) || (folders.includes(path.dirname(candidate)) && isProjectFolder(path.dirname(candidate), roots))) &&
      // cmd.exe reads the arguments of a .cmd or .bat file again.
      (process.platform !== 'win32' || /\.(?:exe|com)$/i.test(candidate)));
  if (!found) throw new Error('Install ' + name + ' to use it' + (process.platform === 'win32' ? ' (a .cmd or .bat file is not started)' : ''));
  return found;
}

/** The current executable, unless it is Electron or Bun. */
function nodeProgram(root: string): string {
  if (!process.versions.electron && !process.versions.bun) return process.execPath;
  const found = findProgram('node', root);
  assertHostLaunch();
  // A version manager puts a launcher on PATH. npm is next to the real program.
  return execFileSync(found, ['-p', 'process.execPath'], {
    cwd: path.dirname(found), encoding: 'utf8', timeout: 5000, windowsHide: true, env: projectToolEnv(root),
  }).trim();
}

/** The folder of a package installed in the project, or higher in its Git repository. It can be a link. */
export function projectPackage(directory: string, name: string): string | undefined {
  const root = realPathOf(directory);
  const repository = projectRoots(root).at(-1)!;
  for (let folder = root; ; folder = path.dirname(folder)) {
    const home = path.join(folder, 'node_modules', name);
    if (fs.existsSync(path.join(home, 'package.json'))) return home;
    if (folder === repository) return undefined;
  }
}

/** The script of a package of the project, which stays in its repository. */
function packageScript(root: string, name: string): string {
  if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) throw new Error('Invalid package name: ' + name);
  const repository = projectRoots(root).at(-1)!;
  const home = projectPackage(root, name);
  if (!home) throw new Error('Install ' + name + ' in the project to use it');
  const manifest = realPathOf(path.join(home, 'package.json'));
  if (relativeInsideRoot(repository, manifest) === null) {
    throw new Error('The package ' + name + ' is installed outside the project: ' + manifest);
  }
  let bin: string | Record<string, string> | undefined;
  try {
    ({ bin } = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { bin?: typeof bin });
  } catch {
    // The original message has a part of the text, and a link can lead to any file.
    throw new Error('The package.json of ' + name + ' cannot be read');
  }
  const script = typeof bin === 'string' ? bin : bin?.[name.split('/').at(-1)!];
  const target = script && realPathOf(path.join(home, script));
  // Node would follow the "main" of a folder, which can be anywhere.
  if (!target || !fs.statSync(target).isFile()) throw new Error('The package ' + name + ' has no command');
  // pnpm links the package of a workspace to the root of the repository.
  if (relativeInsideRoot(repository, target) === null) {
    throw new Error('The package ' + name + ' is installed outside the project: ' + target);
  }
  return target;
}

/**
 * Program and arguments of "tool", then the files. There is no shell, npm or
 * .cmd file on the way, so each argument arrives as it is on every platform.
 * "npx x" means the package x of the project: nothing is downloaded. On Windows
 * "npm" is a .cmd file, so its script is started instead.
 */
export function projectToolCommand(directory: string, tool: string[], files: string[] = [], folders = false): [string, ...string[]] {
  const root = realPathOf(directory);
  const [program = '', ...args] = tool;
  const targets = files.map(file => projectFile(root, file, folders));
  if (program === 'npx') return [nodeProgram(root), packageScript(root, args[0] ?? ''), ...args.slice(1), ...targets];
  if (program === 'npm' && process.platform === 'win32') {
    const node = nodeProgram(root);
    const own = process.env.npm_execpath;
    const script = [own && /(?:^|[\\/])npm-cli\.[cm]?js$/i.test(own) && isOutside(own, projectRoots(root)) ? own : '',
      path.join(path.dirname(node), 'node_modules/npm/bin/npm-cli.js')]
      .find(file => file && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
    if (!script) throw new Error('npm is not installed next to ' + node);
    return [node, script, ...args, ...targets];
  }
  return [program === 'node' ? nodeProgram(root) : findProgram(program, root), ...args, ...targets];
}

export interface ProjectToolResult {
  /** null when the tool did not start or did not end by itself. */
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Why there is no status. */
  error?: string;
}

interface LaunchOptions { timeout?: number; env?: Record<string, string>; folders?: boolean }

const notStarted = (error: string): ProjectToolResult => ({ status: null, stdout: '', stderr: '', timedOut: false, error });

async function hostRefusal(directory: string): Promise<string | undefined> {
  return importedHostRefusal()?.error ?? await trackedSecretShellRefusal(directory);
}

/** The only launcher of the lint and test engines. It never rejects. */
export async function runProjectTool(
  directory: string, tool: string[], files: string[] = [], options: LaunchOptions = {},
): Promise<ProjectToolResult> {
  const refusal = await hostRefusal(directory);
  return refusal ? notStarted(refusal) : launch(directory, tool, files, options);
}

/**
 * Git on the work tree of the project. Its filters are found with the same
 * program and environment as the command. Outside a work tree, "git diff"
 * would compare any two files of the disk.
 */
export async function runProjectGit(directory: string, args: string[], options: LaunchOptions = {}): Promise<ProjectToolResult> {
  const refusal = await hostRefusal(directory);
  if (refusal) return notStarted(refusal);
  const tree = await launch(directory, ['git', ...withGitSafety(['rev-parse', '--is-inside-work-tree'])], [], options);
  if (tree.status !== 0) return tree;
  if (tree.stdout.trim() !== 'true') return notStarted('The project is not a Git work tree');
  const names = await launch(directory, ['git', ...withGitSafety(GIT_FILTER_QUERY)], [], options);
  if (names.status !== 0) return names;
  try {
    return await launch(directory, ['git', ...withGitSafety(args, gitFilterNames(names.stdout))], [], options);
  } catch (error) {
    return notStarted(error instanceof Error ? error.message : String(error));
  }
}

async function launch(
  directory: string, tool: string[], files: string[], { timeout, env, folders }: LaunchOptions,
): Promise<ProjectToolResult> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const result = (status: number | null, error?: string, timedOut = false): ProjectToolResult =>
    ({ status, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), timedOut, ...(error ? { error } : {}) });
  let child: ChildProcess;
  try {
    const [program, ...args] = projectToolCommand(directory, tool, files, folders);
    assertHostLaunch();
    child = spawnTimed(program, args, {
      cwd: realPathOf(directory), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: projectToolEnv(directory, env),
    });
  } catch (error) {
    return result(null, error instanceof Error ? error.message : String(error));
  }
  return new Promise(resolve => {
    let size = 0;
    let timer: NodeJS.Timeout | undefined;
    let stopped: ProjectToolResult | undefined;
    const end = (value: ProjectToolResult): void => {
      clearTimeout(timer);
      resolve(stopped ?? value);
    };
    const stop = (message: string, timedOut: boolean): void => {
      stopped = result(null, message, timedOut);
      void stopTimedOutChild(child).then(() => end(stopped!));
    };
    if (timeout) timer = setTimeout(() => stop('Timed out after ' + timeout + ' ms', true), timeout);
    for (const [stream, chunks] of [[child.stdout, out], [child.stderr, err]] as const) {
      stream?.on('data', (chunk: Buffer) => {
        if (size > MAX_OUTPUT) return;
        chunks.push(chunk);
        size += chunk.length;
        if (size > MAX_OUTPUT) stop('The output is longer than ' + MAX_OUTPUT + ' bytes', false);
      });
    }
    child.once('error', error => end(result(null, error.message)));
    child.once('close', (status, signal) => end(result(status, status === null ? 'Stopped by ' + signal : undefined)));
  });
}

const matches = (file: string, patterns: string[]): boolean =>
  patterns.some(pattern => pattern.startsWith('*') ? file.endsWith(pattern.slice(1)) : path.basename(file) === pattern);

/**
 * The files which a tool may change in "target": ordinary files of the project
 * with one of these names. A link is never in the list, so the tool does not
 * have to be trusted to skip it. Git leaves out the ignored files.
 */
export async function filesToFix(directory: string, target: string, patterns: string[]): Promise<string[]> {
  const root = realPathOf(directory);
  const start = projectFile(root, target, true);
  // The person named this file.
  if (fs.statSync(start).isFile()) return [start];
  const { status, stdout } = await runProjectTool(root, ['git', ...withGitSafety(
    ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', start], root)], [], { timeout: 20_000 });
  const names = status === 0 ? stdout.split('\0').filter(Boolean).map(name => path.join(root, name)) : [...entriesOf(start)];
  return [...new Set(names)].filter(file => {
    if (!matches(file, patterns)) return false;
    try {
      return exactPath(projectFile(root, file)).same(file);
    } catch {
      return false; // Missing, a folder, protected, or a link which leaves the project.
    }
  });
}

/** For a tool which changes a whole package and accepts no list of files. */
export function refuseLinks(directory: string, target: string, patterns: string[]): void {
  const root = realPathOf(directory);
  const start = projectFile(root, target, true);
  if (fs.statSync(start).isFile()) return;
  for (const file of entriesOf(start)) {
    if (!fs.lstatSync(file).isSymbolicLink()) continue;
    try {
      projectFile(root, file, true);
      continue;
    } catch {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat || !(stat.isDirectory() || matches(file, patterns))) continue;
    }
    throw new Error('This tool changes a whole package, which has a link to another place: ' + path.relative(root, file));
  }
}

/** Files and links below a folder. No link is followed. */
function* entriesOf(folder: string): Generator<string> {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (!entry.isDirectory()) yield file;
    else if (entry.name !== 'node_modules' && entry.name !== '.git') yield* entriesOf(file);
  }
}
