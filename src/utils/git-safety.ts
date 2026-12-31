import { checkAutomaticNetwork } from '../providers/model-egress.js';
import { execFileSync } from 'node:child_process';
import { devNull } from 'node:os';

/**
 * Path Git can open as an empty config file.
 * Node's `devNull` is `\\.\nul` on Windows, and Git rejects that path.
 * The non-Windows value is the literal `/dev/null`: on a Windows host
 * `devNull` stays `\\.\nul` even when `process.platform` is stubbed.
 */
export function gitNullDevice(): string {
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

/** Internal Git operations must not run repository-configured programs. */
export const GIT_SAFETY_ARGS = [
  '-c', 'core.fsmonitor=false', '-c', 'diff.external=',
  '-c', `core.hooksPath=${devNull}`, '-c', 'core.sshCommand=false',
  '-c', 'core.askPass=', '-c', 'credential.helper=',
  '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
] as const;
const READ_DIFF_COMMANDS = new Set(['diff', 'show', 'log', 'whatchanged']);
// These commands can convert worktree content through clean/smudge/process.
const FILTER_COMMANDS = new Set([...READ_DIFF_COMMANDS, 'status', 'add', 'stash',
  'checkout', 'switch', 'restore', 'reset', 'read-tree', 'write-tree', 'update-index', 'checkout-index',
  'merge', 'cherry-pick', 'rebase', 'am', 'commit', 'worktree']);

function commandIndex(args: readonly string[]): number {
  let verb = 0;
  while (args[verb]?.startsWith('-')) {
    const option = args[verb++];
    if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(option ?? '')) verb++;
  }
  return verb;
}

export function checkGitNetwork(verb?: string): void {
  if (verb === 'push') checkAutomaticNetwork('Git publishing');
  if (verb && ['pull', 'fetch', 'clone', 'ls-remote'].includes(verb)) checkAutomaticNetwork('Git downloads');
}

function filterNeutralizerArgs(names: Iterable<string>): string[] {
  const neutralizers: string[] = [];
  for (const name of names) {
    if (name.includes('=')) throw new Error('Unsafe Git filter name');
    for (const key of ['clean', 'smudge', 'process']) neutralizers.push('-c', `filter.${name}.${key}=`);
    neutralizers.push('-c', `filter.${name}.required=false`);
  }
  return neutralizers;
}

/** Lists the names for gitFilterNames. The exit code is 0 also without a filter. */
export const GIT_FILTER_QUERY = ['config', '--null', '--name-only', '--list'] as const;

/** Filter drivers in NUL-separated names of the Git configuration. */
export function gitFilterNames(output: string): string[] {
  return [...new Set(output.split('\0').map(key => /^filter\.(.+)\.[^.]+$/.exec(key)?.[1]).filter((name): name is string => Boolean(name)))];
}

/** Git config reads driver names without executing repository filters. */
function gitFilterNeutralizers(cwd: string, prefix: readonly string[] = []): string[] {
  let output: string;
  try {
    output = execFileSync('git', withGitSafety([...prefix, 'config', '--null', '--name-only', '--get-regexp', '^filter\\.'], cwd), {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
  } catch (error) {
    if ((error as { status?: number }).status === 1) return [];
    throw new Error('Cannot inspect Git filter configuration safely', { cause: error });
  }
  return filterNeutralizerArgs(gitFilterNames(output));
}

/**
 * `context` is either the working directory, whose filter drivers are
 * discovered for commands that may convert content, or the filter names
 * a caller already discovered with its own Git environment (git-tool,
 * project-tool). The discovery starts the "git" of PATH with the whole
 * environment: a caller which chooses its Git gives the names.
 */
export function withGitSafety(args: readonly string[], context: string | readonly string[] = process.cwd()): string[] {
  const safe = [...args];
  const verb = commandIndex(safe);
  checkGitNetwork(safe[verb]);
  if (READ_DIFF_COMMANDS.has(safe[verb] ?? '')) {
    safe.splice(verb + 1, 0, '--no-ext-diff', '--no-textconv');
  }
  const filterArgs = typeof context === 'string'
    ? (FILTER_COMMANDS.has(safe[verb] ?? '') ? gitFilterNeutralizers(context, args.slice(0, verb)) : [])
    : filterNeutralizerArgs(context);
  return [...safe.slice(0, verb), ...GIT_SAFETY_ARGS, ...filterArgs, ...safe.slice(verb)];
}

/** Reject shell control flow: a single prefix cannot protect a second executable. */
function assertSingleGitCommand(command: string): void {
  let quote: "'" | '"' | undefined;
  const reject = (): never => { throw new Error('Expected a single internal Git command; use separate guarded invocations'); };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (char === '\\') {
      const next = command[++i];
      if (!next || /[\r\n]/.test(next)) reject();
      continue;
    }
    if (char === '`' || (char === '$' && command[i + 1] === '(')) reject();
    if (quote === '"') {
      if (char === '"') quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char && /[;&|()\r\n]/.test(char)) {
      reject();
    }
  }
  if (quote) reject();
}

/**
 * Single-quoted literal read identically by Bash and PowerShell. A value with
 * a quote is refused, so this leaf module does not import the shell
 * configuration (its executable probe binds child_process at load time).
 */
function quoteShellLiteral(value: string): string {
  if (value.includes("'")) throw new Error('Unsafe Git filter name');
  return `'${value}'`;
}

/** For one internal Git invocation; user-provided shell expressions stay unchanged. */
export function safeGitCommand(command: string, cwd = process.cwd()): string {
  if (!/^git(?:\s|$)/.test(command)) throw new Error('Expected an internal git command');
  assertSingleGitCommand(command);
  // Preserve shell quoting while locating the verb after options such as -C.
  const words = [...command.matchAll(/(?:[^\s"'\\]+|\\.|"(?:\\.|[^"])*"|'[^']*')+/g)];
  const verb = words[commandIndex(words.slice(1).map(word => word[0])) + 1];
  checkGitNetwork(verb?.[0]);
  const end = verb ? verb.index + verb[0].length : 0;
  const withDiffGuard = verb && READ_DIFF_COMMANDS.has(verb[0])
    ? `${command.slice(0, end)} --no-ext-diff --no-textconv${command.slice(end)}`
    : command;
  const prefix = words.slice(1, commandIndex(words.slice(1).map(word => word[0])) + 1).map(word => {
    // Global options must be literals so discovery observes the same repository.
    if (/[$`]/.test(word[0])) throw new Error('Git global options must be literal');
    return word[0].replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, double: string | undefined, single: string | undefined, escaped: string | undefined) => double ?? single ?? escaped ?? '');
  });
  const filters = verb && FILTER_COMMANDS.has(verb[0])
    ? gitFilterNeutralizers(cwd, prefix).map(quoteShellLiteral).join(' ') : '';
  const guarded = filters && verb
    ? `${withDiffGuard.slice(0, verb.index)}${filters} ${withDiffGuard.slice(verb.index)}`
    : withDiffGuard;
  return guarded.replace(/^git(?=\s|$)/, `git ${GIT_SAFETY_ARGS.join(' ')}`);
}
