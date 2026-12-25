/**
 * Safe Binaries System
 *
 * Maintains a list of commands that are safe to execute without
 * user approval. These are read-only or informational commands
 * that cannot modify the filesystem or system state.
 */

import { logger } from '../utils/logger.js';
import { parseBashCommand, type ParsedCommand } from './bash-parser.js';

// ============================================================================
// Safe Binaries List
// ============================================================================

export const SAFE_BINARIES: readonly string[] = [
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find',
  'which', 'whoami', 'pwd', 'echo', 'date', 'uname', 'hostname',
  'env', 'printenv', 'file', 'stat', 'du', 'df', 'free', 'uptime',
  'id', 'groups', 'locale', 'tty', 'basename', 'dirname',
  'realpath', 'readlink', 'md5sum', 'sha256sum', 'sort', 'uniq',
  'tr', 'cut', 'paste', 'diff', 'comm', 'seq', 'true', 'false',
  'test', 'expr',
  'git',
  // PowerShell read-only cmdlets
  'Get-ChildItem', 'Get-Content', 'Select-String', 'Measure-Object',
  'Get-Location', 'Get-Item', 'Test-Path', 'Resolve-Path', 'Get-FileHash',
] as const;

const SAFE_POWERSHELL_BINARIES = new Map(
  SAFE_BINARIES
    .filter(binary => binary.includes('-'))
    .map(binary => [binary.toLowerCase(), binary]),
);

/**
 * Options that turn an otherwise read-only command into a mutating command or
 * an arbitrary command runner. These are deliberately matched after quote
 * removal because quoted shell arguments still reach the binary unchanged.
 */
const UNSAFE_FIND_ACTIONS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fls',
  '-fprint',
  '-fprint0',
  '-fprintf',
]);

const SAFE_ENV_OPTIONS_WITH_VALUE = new Set(['-u', '--unset', '-C', '--chdir']);
const UNIQ_OPTIONS_WITH_VALUE = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']);
/** Environment prefixes that cannot change which program runs or what it executes. */
const HARMLESS_ENV_PREFIX = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|TERM|COLUMNS|LINES)$/;
/** Prefixes that are harmless only with these exact values. */
const HARMLESS_ENV_VALUES: ReadonlyMap<string, readonly string[]> = new Map([
  ['GIT_PAGER', ['', 'cat']],
  ['PAGER', ['', 'cat']],
  ['GIT_TERMINAL_PROMPT', ['0']],
]);
const SAFE_ENV_OPTIONS = new Set([
  '-i',
  '--ignore-environment',
  '-0',
  '--null',
  '--debug',
  '--help',
  '--version',
]);

// ============================================================================
// SafeBinariesChecker
// ============================================================================

/**
 * GNU getopt_long and git parse-options accept any unambiguous prefix of a
 * long option: `sort --out=F` is `sort --output=F` (audit 2026-10-21,
 * finding 16). True when `arg` is `--X` or `--X=…` and X (one character
 * suffices) starts one of `names`. Ambiguous prefixes are treated as matching:
 * the command is then prompted, never run unprompted.
 */
export function isLongOptionPrefixOf(arg: string, names: readonly string[]): boolean {
  if (!arg.startsWith('--') || arg.length <= 2) return false;
  const name = arg.slice(2).split('=')[0]?.toLowerCase() ?? '';
  if (name === '') return false;
  return names.some((option) => option.startsWith(name));
}

export class SafeBinariesChecker {
  private static instance: SafeBinariesChecker | null = null;

  private safeBinaries: Set<string>;
  private customized = false;

  private constructor() {
    this.safeBinaries = new Set(SAFE_BINARIES);
  }

  static getInstance(): SafeBinariesChecker {
    if (!SafeBinariesChecker.instance) {
      SafeBinariesChecker.instance = new SafeBinariesChecker();
    }
    return SafeBinariesChecker.instance;
  }

  static resetInstance(): void {
    SafeBinariesChecker.instance = null;
  }

  isSafe(command: string): boolean {
    const trimmed = command.trim();
    if (!trimmed) return false;

    return this.isEntireExpressionSafe(trimmed);
  }

  isSafeChain(command: string): boolean {
    const trimmed = command.trim();
    if (!trimmed) return false;

    return this.isEntireExpressionSafe(trimmed);
  }

  getSafeBinaries(): string[] {
    return Array.from(this.safeBinaries).sort();
  }

  addSafeBinary(name: string): void {
    this.safeBinaries.add(name);
    this.customized = true;
    logger.debug('Added safe binary', { name });
  }

  removeSafeBinary(name: string): void {
    this.safeBinaries.delete(name);
    this.customized = true;
    logger.debug('Removed safe binary', { name });
  }

  isCustomized(): boolean {
    return this.customized;
  }

  private isEntireExpressionSafe(command: string): boolean {
    // The AST parser identifies every command in pipelines/chains. A lexical
    // pre-pass covers shell constructs that the fallback parser intentionally
    // normalizes away (notably redirects and command substitutions).
    if (this.hasUnsafeShellSyntax(command)) return false;

    const parsed = parseBashCommand(command);
    if (parsed.warnings.length > 0 || parsed.commands.length === 0) return false;

    return parsed.commands.every(parsedCommand => this.isParsedCommandSafe(parsedCommand));
  }

  private isParsedCommandSafe(parsedCommand: ParsedCommand): boolean {
    if (parsedCommand.isSubshell) return false;
    // The parsers drop leading `NAME=value` assignments from `command`/`args`.
    if (!this.hasOnlyHarmlessEnvPrefix(parsedCommand.raw)) return false;

    const binary = this.basename(parsedCommand.command);
    const canonicalPowerShellBinary = SAFE_POWERSHELL_BINARIES.get(binary.toLowerCase());
    const safeBinary = this.safeBinaries.has(binary)
      ? binary
      : canonicalPowerShellBinary && this.safeBinaries.has(canonicalPowerShellBinary)
        ? canonicalPowerShellBinary
        : null;
    if (!safeBinary) return false;

    const args = parsedCommand.args.map(arg => this.stripOuterQuotes(arg));

    switch (safeBinary) {
      case 'find':
        return !args.some(arg => UNSAFE_FIND_ACTIONS.has(arg.toLowerCase()));
      case 'rg':
        return !args.some(arg => {
          const option = arg.toLowerCase();
          return option === '--pre'
            || option.startsWith('--pre=')
            || option === '--hostname-bin'
            || option.startsWith('--hostname-bin=')
            // Compressed search delegates to external decompression tools.
            || option === '--search-zip'
            || option === '-z';
        });
      case 'sort':
        return !args.some(arg => {
          const option = arg.toLowerCase();
          return option === '-o'
            || /^-o.+/.test(option)
            || this.isSortClusterWithOutput(arg)
            || isLongOptionPrefixOf(arg, ['output', 'compress-program']);
        });
      case 'uniq':
        // `uniq INPUT OUTPUT`: the second operand is written.
        return this.countOperands(args, UNIQ_OPTIONS_WITH_VALUE) <= 1;
      case 'file':
        return !args.some(arg => arg === '-C' || isLongOptionPrefixOf(arg, ['compile']));
      case 'hostname':
        return this.isHostnameQuery(args);
      case 'date':
        return !args.some(arg => arg === '-s' || isLongOptionPrefixOf(arg, ['set']));
      case 'env':
        return this.isEnvironmentQuery(args);
      case 'git':
        return this.isGitQuery(args);
      default:
        return true;
    }
  }

  /**
   * Reject syntax that can write, spawn hidden commands, or hide additional
   * commands from a simple command list. Quote-aware scanning avoids treating
   * literals such as `echo "a > b"` as redirections.
   */
  private hasUnsafeShellSyntax(command: string): boolean {
    let quote: 'none' | 'single' | 'double' = 'none';
    let escaped = false;

    for (let index = 0; index < command.length; index++) {
      const char = command[index];
      const next = command[index + 1];

      if (escaped) {
        if (char === '\n' || char === '\r') return true;
        escaped = false;
        continue;
      }

      if (quote === 'single') {
        if (char === "'") quote = 'none';
        continue;
      }

      if (char === '\\') {
        escaped = true;
        continue;
      }

      if (quote === 'double') {
        if (char === '"') {
          quote = 'none';
          continue;
        }
        if (char === '`' || (char === '$' && next === '(')) return true;
        continue;
      }

      if (char === "'") {
        quote = 'single';
        continue;
      }
      if (char === '"') {
        quote = 'double';
        continue;
      }

      if (char === '`' || (char === '$' && next === '(')) return true;
      if ((char === '<' || char === '>') && next === '(') return true;
      if (char === '(' || char === ')') return true;

      // Any output redirect can create/truncate a file. Input redirects remain
      // eligible, except heredocs/FD duplication which have richer semantics.
      if (char === '>') return true;
      if (char === '<' && (next === '<' || next === '&')) return true;

      // The fallback AST parser does not split newlines or background jobs.
      if (char === '\n' || char === '\r') return true;
      if (char === '&') {
        if (next !== '&') return true;
        index++;
      }
    }

    return escaped || quote !== 'none';
  }

  private isEnvironmentQuery(args: string[]): boolean {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index] ?? '';

      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
      if (SAFE_ENV_OPTIONS.has(arg)) continue;
      if (arg.startsWith('--unset=') || arg.startsWith('--chdir=')) continue;

      if (SAFE_ENV_OPTIONS_WITH_VALUE.has(arg)) {
        if (index + 1 >= args.length) return false;
        index++;
        continue;
      }

      // `env -S`/`--split-string` and the first non-option argument launch a
      // utility, so they cannot inherit env's read-only classification.
      return false;
    }

    return true;
  }

  private isHostnameQuery(args: string[]): boolean {
    if (args.some(arg => arg === '-b' || arg === '-F' || isLongOptionPrefixOf(arg, ['boot', 'file']))) {
      return false;
    }

    // A positional hostname asks the utility to change the system hostname.
    return args.every(arg => arg.startsWith('-'));
  }

  private isGitQuery(args: string[]): boolean {
    const [subcommand, ...rest] = args;
    if (!subcommand || subcommand.startsWith('-')) return false;
    const safe = new Set([
      'status', 'diff', 'show', 'rev-parse', 'describe', 'ls-files',
      'ls-tree', 'cat-file', 'blame', 'shortlog',
    ]);
    // diff/show/log accept the diff option `--output=<file>`, which writes.
    if (['diff', 'show', 'log'].includes(subcommand)
      && rest.some(arg => isLongOptionPrefixOf(arg, ['output']))) {
      return false;
    }
    if (safe.has(subcommand) || subcommand === 'log') return true;
    if (subcommand === 'remote') {
      return rest.length === 0 || (rest.length === 1 && rest[0] === '-v');
    }
    if (subcommand === 'branch') {
      const readOnlyOptions = new Set([
        '--list', '--show-current', '--contains', '--no-contains',
        '--merged', '--no-merged',
      ]);
      return rest.length === 0 || rest.every(arg => arg.startsWith('-') && readOnlyOptions.has(arg));
    }
    if (subcommand === 'tag') {
      return rest.length === 0 || rest[0] === '--list';
    }
    return false;
  }

  /**
   * Leading assignments can change what runs (`PATH`, `LD_PRELOAD`) or make
   * a read-only binary start a program (`GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`,
   * `RIPGREP_CONFIG_PATH`). Only locale/display variables are accepted.
   */
  private hasOnlyHarmlessEnvPrefix(raw: string): boolean {
    let rest = raw.trimStart();
    for (;;) {
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(rest);
      if (!assignment) return true;
      const name = assignment[1] ?? '';
      rest = rest.slice(assignment[0].length);
      const valueToken = /^(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"]+)*/.exec(rest)?.[0] ?? '';
      rest = rest.slice(valueToken.length).trimStart();
      if (HARMLESS_ENV_PREFIX.test(name)) continue;
      // A pager IS a command: `GIT_PAGER=cat` / empty keep git non-interactive.
      const value = valueToken.replace(/^(['"])(.*)\1$/, '$2');
      if (HARMLESS_ENV_VALUES.get(name)?.includes(value)) continue;
      return false;
    }
  }

  /** `-uo F`, `-no F`: a short-option cluster that contains `o` (output). */
  private isSortClusterWithOutput(arg: string): boolean {
    if (!/^-[^-]/.test(arg)) return false;
    for (const flag of arg.slice(1)) {
      if (flag === 'o') return true;
      // The rest of the cluster is the value of these options (`-t,`, `-k2`).
      if ('ktST'.includes(flag)) return false;
    }
    return false;
  }

  /** Count the non-option operands of a command line. */
  private countOperands(args: string[], optionsWithValue: ReadonlySet<string>): number {
    let operands = 0;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index] ?? '';
      if (arg === '--') return operands + (args.length - index - 1);
      if (arg.startsWith('-') && arg !== '-') {
        if (optionsWithValue.has(arg)) index++;
        continue;
      }
      operands++;
    }
    return operands;
  }

  private stripOuterQuotes(value: string): string {
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
        return value.slice(1, -1);
      }
    }
    return value;
  }

  private basename(command: string): string {
    if (!command.includes('/') && !command.includes('\\')) return command;
    const normalized = command.replace(/\\/g, '/');
    const trustedPrefixes = ['/bin/', '/usr/bin/', '/usr/local/bin/', '/sbin/', '/usr/sbin/'];
    if (!trustedPrefixes.some(prefix => normalized.startsWith(prefix))) return normalized;
    return normalized.split('/').pop() || normalized;
  }
}
