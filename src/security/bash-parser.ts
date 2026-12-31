/**
 * Accepted shell grammar. Anything else marks the whole input uncertain.
 * POSIX list = simple ((';' | LF | '&' | '&&' | '||' | '|') simple)*
 * simple  = [NAME=value ...] literal-program word* with optional redirects
 * redirect = [digits] ('<' | '>' | '>>' | '>&' | '<&') word
 * word    = adjacent literal fragments, single/double quotes and escapes
 * Bare letters, digits, _ . / : + , @ % = # - ^, internal ~ and cd ~/path.
 * POSIX # starts a comment at a word boundary. Backslash joins LF or quotes,
 * inside double quotes only dollar, backtick, quote, backslash or LF.
 * Data may contain $name, ${name}, $digit and recursively checked $(list).
 * No expansion in program names, launcher options or executable text.
 * env -i/--ignore-environment, -u/--unset NAME, -C/--chdir DIR.
 * sudo -n/-E/-H, -u/--user USER, -g/--group GROUP. exec/nohup: no flags.
 * command/time -p. command -v/-V queries names. -- ends launcher options.
 * sh/bash/dash/ash/ksh/mksh/zsh: -[lixeu]*c text [parameters] or script file.
 * script: -[qefa]*c text or --command[=]text [log]. Flags may be separate.
 * Windows: literalWindowsList checks the full source against the parsed argv.
 * Unsupported segments are still scanned for recognized refusals.
 * Limits: 32 nested substitutions, 10 wrapper levels, 128 wrappers in total.
 */
import { POWERSHELL_ARGS_PREFIX } from '../utils/shell-startup.js';
import { knownCommand, launchers, movesDirectory, systemProgram } from './command-forms.js';
import { joinCommandLines, literalWindowsList, programName } from './normalized-command-paths.js';
import { isDangerousCommand } from './dangerous-patterns.js';
import {
  parsePowerShellCommand,
  type PowerShellParserOptions,
} from './powershell-parser.js';

export interface ParsedCommand {
  /** The base command name (e.g., 'rm', 'git', 'npm') */
  command: string;
  /** Full argument list */
  args: string[];
  /** The raw text of this command segment */
  raw: string;
  /** How this command connects to the next: |, &&, ||, ;, or null */
  connector: string | null;
  /** Whether this is inside a subshell or command substitution */
  isSubshell: boolean;
  redirects?: string[];
  assignments?: string[];
  scope?: ShellScope;
  directories?: string[];
  launcher?: boolean;
  operands?: string[];
  verbIndex?: number;
  pathOptions?: Map<number, [string, string]>;
  wrapper?: boolean;
}

export interface ShellScope { parent?: ShellScope; directories?: string[] }

export interface ParseResult {
  commands: ParsedCommand[];
  /** Compatibility field, always false */
  usedTreeSitter: boolean;
  /** Any parsing warnings */
  warnings: string[];
  /** Whether the selected shell parser found output/input redirection. */
  hasRedirection?: boolean;
  clearsEnvironment?: boolean;
  writes?: boolean;
  complex?: boolean;
  unsafeForAllow?: boolean;
  /** The text gives its programs another home directory. */
  movesHome?: boolean;
}

export type ShellKind = 'posix' | 'powershell' | 'cmd' | 'unknown';

export interface ShellParseOptions {
  /** Resolved shell executable/name when the command itself is not wrapped. */
  shell?: string;
  powershell?: PowerShellParserOptions;
}

export function shellKind(executable: string | undefined): ShellKind {
  if (!executable) return 'unknown';
  const base = programName(executable);
  if (base === 'powershell' || base === 'pwsh') return 'powershell';
  if (base === 'cmd') return 'cmd';
  if (/^(?:bash|sh|zsh|dash|ash|ksh|mksh)$/.test(base)) return 'posix';
  return 'unknown';
}

type Segment = ParsedCommand & { dynamic?: Set<number>; split?: Set<number> };
const assignment = /^[A-Za-z_]\w*\+?=/;
function noteAssignment(word: string, result: ParseResult) {
  if (/^(?:CODEBUDDY_)?HOME(?:\+?=|$)/.test(word)) result.movesHome = true;
  if (/^CDPATH\+?=/.test(word)) result.warnings.push('Unknown directory');
}
function scan(input: string, shell: 'cmd' | 'posix' | 'simple', result: ParseResult, root: ShellScope = {}): Segment[] {
  const cmd = shell === 'cmd', simple = shell === 'simple';
  const uncertain = () => { if (!result.warnings.length) result.warnings.push('Unsupported shell syntax'); };
  let i = 0;
  function list(end: string, depth: number, scope: ShellScope): Segment[] {
    if (depth > 32) throw new Error('Shell nesting limit exceeded');
    const commands: Segment[] = [];
    let redirects: string[] = [], assignments: string[] = [];
    let inner: Segment[] = [], argv: string[] = [], dynamic = new Set<number>(), split = new Set<number>();
    let pending = false, start = i, from = i, word = '', quote = '', target = false, expanded = false;
    function finishWord() {
      if (from >= i) return;
      const raw = input.slice(from, i);
      if (target) redirects.push(word);
      else if (simple || cmd || argv.length || !assignment.test(raw)) {
        if (expanded) {
          dynamic.add(argv.length);
          if (!/^\w+="[^"]*"$/.test(raw)) split.add(argv.length);
        }
        argv.push(word);
      } else {
        noteAssignment(word, result);
        assignments.push(word.slice(word.indexOf('=') + 1));
      }
      target = expanded = false;
      word = '';
    }
    function finish(connector: string | null) {
      finishWord();
      const raw = input.slice(start, i).trim();
      if (target || (!raw && (pending || (connector && input[i] !== '\n')))) uncertain();
      pending = connector === '&&' || connector === '||' || connector === '|';
      if (argv.length) commands.push({
        command: argv[0]!, args: argv.slice(1), raw,
        scope, redirects, assignments, connector, isSubshell: depth > 0, ...(dynamic.size && { dynamic, split }),
      });
      else if (redirects.length || assignments.length) { uncertain(); }
      assignments = [];
      redirects = [];
      commands.push(...inner);
      inner = [];
      argv = [];
      dynamic = new Set();
      split = new Set();
      target = false;
    }
    for (; i < input.length; i++) {
      const ch = input.charAt(i), next = input.charAt(i + 1);
      if (!quote && ch === end && argv[0] !== 'case') break;
      if (ch === (cmd ? '^' : '\\') && quote !== "'" && !(cmd && quote)) {
        if (cmd || !next) uncertain();
        if (next === '\n') { if (from === i) from += 2; i++; continue; }
        if (next && (cmd || (quote ? /[$`"\\]/.test(next) : !simple || /[ \t'"\\]/.test(next)))) {
          word += next;
          i++;
          continue;
        }
      }
      if (!simple && !cmd && quote !== "'") {
        if (ch === '`' || (next === '(' && (ch === '$' || (!quote && /[<>]/.test(ch))))) {
          if (ch !== '$' || input[i + 2] === '(') uncertain();
          result.complex = result.unsafeForAllow = true;
          const begin = i;
          i += ch === '`' ? 1 : 2;
          inner.push(...list(ch === '`' ? '`' : ')', depth + 1, { parent: scope }));
          expanded = true;
          word += input.slice(begin, i + 1);
          continue;
        }
        if (ch === '$') {
          const variable = input.slice(i).match(/^\$(?:[a-zA-Z_]\w*|\d|\{[a-zA-Z_]\w*\})/)?.[0];
          if (variable) { expanded = true; word += variable; i += variable.length - 1; continue; }
          uncertain();
          if (!quote && (next === "'" || next === '"')) continue;
        }
      }
      if (quote || ch === '"' || (!cmd && ch === "'")) {
        if (!quote || quote === ch) quote = quote ? '' : ch;
        else word += ch;
        continue;
      }
      if (!simple) {
        if (!cmd && ch === '#' && from === i) {
          finish(null);
          while (i < input.length && input[i] !== '\n') i++;
          start = from = i + 1;
          continue;
        }
        if (ch === '<' || ch === '>' || (ch === '&' && next === '>')) {
          if (cmd) uncertain();
          result.hasRedirection = true;
          if (ch !== '<' && !/^(?:[>|]?\s*\/dev\/null|&\s*(?:\d+|-))(?=$|[\s;&|)])/.test(input.slice(i + 1))) result.writes = result.unsafeForAllow = true;
          if (!target && (cmd ? /^\d$/ : /^\d+$/).test(input.slice(from, i))) { from = i; word = ''; }
          finishWord();
          if (target || ch === '&' || (ch === '<' && next === '<')) uncertain();
          if (next === '&' || (ch === '>' && next === '>') || ch === '&') i++;
          target = true;
          from = i + 1;
          continue;
        }
        if (ch === '(') {
          uncertain();
          finish(';');
          i++;
          commands.push(...list(')', depth + 1, { parent: scope }));
          start = from = i + 1;
          continue;
        }
        if (cmd && ch === '/' && !target && !argv.length && word) { uncertain(); finishWord(); from = i; }
        if (cmd && (ch === ',' || (ch === '=' && !/^--[\w-]+$/.test(word)))) { uncertain(); finishWord(); from = i + 1; continue; }
        if (/[;&|\n)]/.test(ch)) {
          const pair = (ch === '&' || ch === '|') && next === ch;
          if (ch === ')' || (cmd && /[;\n]/.test(ch)) || (ch === ';' && next === ';') || (ch === '|' && next === '&')) uncertain();
          finish(pair ? ch + ch : ch === '|' ? '|' : ';');
          if (pair) i++;
          start = from = i + 1;
          continue;
        }
        if (!cmd && (ch === '^' || (ch === '~' && ((word && !/[:=]$/.test(word)) ||
            (from === i && (argv.length === 1 && argv[0] === 'cd' || argv[0] === 'git' && argv.at(-1) === '-C') && (!next || next === '/' || /[ \t;&|\n]/.test(next))))))) { word += ch; continue; }
        if (!/^[\p{L}\p{N}_./:+,@%=# \t-]$/u.test(ch) && !(cmd && /['\\~]/.test(ch))) uncertain();
      }
      if (simple ? /\s/.test(ch) : /[ \t]/.test(ch)) { finishWord(); from = i + 1; }
      else word += ch;
    }
    if (quote) { result.warnings.unshift('Unclosed quote'); expanded = true; }
    finish(null);
    if (end && i >= input.length) uncertain();
    return commands;
  }
  return list('', 0, root);
}

export function tokenizeSimple(input: string): string[] {
  const first = scan(input, 'simple', { commands: [], warnings: [], usedTreeSitter: false })[0];
  return first ? [first.command, ...first.args] : [];
}

function resolveLauncher(segment: Segment, result: ParseResult) {
  const { args, dynamic } = segment;
  const directories: string[] = [];
  let command = segment.command, i = 0;
  function unknown() { result.warnings.push('Unsupported launcher or command'); return segment; }
  while (true) {
    const name = programName(command);
    if (command.startsWith('@') || command === '!' || command === '{') return unknown();
    if (dynamic?.has(i) || !name ||
        !/^[\p{L}\p{N}_./\\:+,@% -]+$/u.test(command) || command.trim() !== command) return unknown();
    if (!systemProgram(command)) break;
    const flags = launchers.get(name);
    if (!flags) break;
    if (name === 'sudo') result.movesHome = true;
    if (name === 'command' && /^-[vV]$/.test(args[i] ?? '') && !dynamic?.has(i + 1)) break;
    while (args[i]?.startsWith('-')) {
      if (dynamic?.has(i + 1)) return unknown();
      const flag = args[i++]!;
      if (name === 'env' && /^(?:-|-[^-]*i[^-]*|--ignore-environment)$/.test(flag)) result.clearsEnvironment = true;
      if (flag === '--') break;
      if (name === 'env' && /^(?:--chdir=|-C).+/.test(flag)) {
        directories.push(flag.replace(/^(?:--chdir=|-C)/, ''));
        continue;
      }
      if (flags[1].includes(flag)) {
        if (i >= args.length || dynamic?.has(i + 1)) return unknown();
        if (flag === '-C' || flag === '--chdir') directories.push(args[i]!);
        else noteAssignment(args[i]!, result);
        i++;
      } else if (!flags[0].includes(flag)) return unknown();
    }
    if (name === 'env' || name === 'sudo') {
      while (assignment.test(args[i] ?? '')) {
        if (segment.split?.has(i + 1)) return unknown();
        noteAssignment(args[i++]!, result);
      }
    }
    if (i >= args.length) return segment;
    command = args[i++]!;
  }
  return i ? { ...segment, directories, redirects: [], assignments: [], command, args: args.slice(i),
    dynamic: new Set(Array.from(dynamic ?? [], n => n - i).filter(n => n >= 0)) } : segment;
}

/** The next directory depends on a value that the text does not give. */
function movesUnread(name: string, { args, pathOptions }: Segment): boolean {
  const unread = (value: string) => /[$`]/.test(value.replace(/^(?:\$HOME|\$\{HOME\})(?=\/|$)/, ''));
  return (/^(cd|pushd|set-location)$/.test(name) && args.some(arg => /^[-+]\d*$/.test(arg) || unread(arg))) ||
    [...pathOptions?.values() ?? []].some(([key, value]) => movesDirectory(name, key) && unread(value));
}

function wrapperOf({ command, args, dynamic }: Segment) {
  const script = programName(command) === 'script';
  const shell = script ? 'posix' : shellKind(command);
  if (shell === 'unknown') return;
  const cmd = shell === 'cmd', ps = shell === 'powershell';
  const options = cmd ? /^\/[dqs]$/i : ps ? /^-(?:noprofile|nologo|noninteractive|sta)$/i
    : script ? /^-[qefa]+$/ : /^-[lixeu]+$/;
  let i = 0;
  while (options.test(args[i] ?? '')) i++;
  if (shell === 'posix' && !script && !i && args[0] && !/^[-+]/.test(args[0]) && !dynamic?.has(1)) return;
  const flag = cmd ? /^(?:\/[dqs])*\/[ck]/i : ps ? /^[-/](?:command|co|c)$/i
    : script ? /^(?:-[qefa]*c|--command(?:=|$))/ : /^-[lixeu]*c$/;
  const match = args[i]?.match(flag);
  const rest = args.slice(i + 1);
  const attached = match && args[i]!.slice(match[0].length);
  if (attached) rest.unshift(attached);
  if (!match || !rest.length || args[i] === '--command=' || (shell === 'posix' && /^[-+]/.test(rest[0]!)) ||
      [...(dynamic ?? [])].some(n => cmd || ps || n <= i + 2) ||
      (script && (rest.length > 2 || rest[1]?.startsWith('-'))) ||
      (cmd && rest.length > 1 && (attached || rest.some(arg => /[&|<>"]/.test(arg))))) {
    return { shell, warning: ps ? 'PowerShell parser refused uncertain wrapper' : 'Unsupported shell wrapper' };
  }
  const program = ps ? rest.join(' ') : cmd && rest.length > 1
    ? rest.map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(' ') : rest[0]!;
  return { shell, program, executable: programName(command) === 'pwsh' ? 'pwsh' : 'powershell' };
}

export function stripShellWrapper(input: string): string {
  if (typeof input !== 'string') return '';
  let shell: ShellKind = 'posix';
  for (let depth = 0; depth < 10 && shell !== 'powershell'; depth++) {
    const result: ParseResult = { commands: [], warnings: [], usedTreeSitter: false };
    let segments: Segment[];
    try { segments = scan(input, shell, result); } catch { break; }
    if (result.hasRedirection || result.warnings.length || segments.length !== 1 || segments[0]?.connector) break;
    const wrapper = wrapperOf(resolveLauncher(segments[0]!, result));
    if (result.warnings.length || wrapper?.program === undefined) break;
    input = wrapper.program;
    shell = wrapper.shell;
  }
  return input;
}

export function parseBashCommand(input: string): ParseResult {
  return parseList(input, 'posix', undefined, false);
}

function parseList(input: string, shell: ShellKind, powershell?: PowerShellParserOptions,
  unwrap = true, depth = 0, budget = { left: 128 }, scope: ShellScope = {}): ParseResult {
  const result: ParseResult = { commands: [], warnings: [], usedTreeSitter: false };
  if (shell === 'posix') result.writes = false;
  if (shell === 'unknown') return { ...result, warnings: ['Unsupported shell'] };
  if (shell === 'posix') input = joinCommandLines(input, 'sh');
  if (input.includes('\\\n') || /(?:^|[\s;&|])--%(?:\s|$)/.test(input)) result.warnings.push('Ambiguous shell text');
  let segments: Segment[];
  try {
    if (shell === 'powershell') {
      const parsed = parsePowerShellCommand(input, powershell);
      result.warnings.push(...parsed.warnings);
      result.commands = parsed.commands;
      result.hasRedirection = parsed.hasRedirection;
      if (parsed.hasRedirection) result.writes = result.unsafeForAllow = true;
      segments = result.commands.map(c => ({ ...c, scope }));
      result.commands = [];
    } else segments = scan(input, shell, result, scope);
  } catch {
    return { ...result, commands: [], warnings: ['Shell parser failed'] };
  }
  if (/[\r\n]/.test(input)) result.complex = true;
  if (segments.at(-1)?.connector || result.complex) result.unsafeForAllow = true;
  const single = unwrap && shell !== 'powershell' && segments.length === 1 && !segments[0]?.connector && !segments[0]?.isSubshell;
  if (shell === 'cmd' && !literalWindowsList(input, true, segments)) result.warnings.push('Unsupported Windows syntax');
  for (const segment of segments) {
    const resolved = resolveLauncher(segment, result);
    if (resolved !== segment) result.commands.push({ ...segment, launcher: true });
    if (!systemProgram(resolved.command)) result.warnings.push('Unsupported program path');
    const name = programName(resolved.command);
    const wrapper = wrapperOf(resolved);
    if (!wrapper) {
      resolved.operands = [];
      resolved.pathOptions = new Map();
      if (!knownCommand(name, resolved.args, resolved.operands, resolved.pathOptions, resolved)) result.warnings.push('Unknown command form');
      if (movesUnread(name, resolved)) result.warnings.push('Unknown directory');
    }
    if (!single || !wrapper) result.commands.push(wrapper ? { ...resolved, wrapper: true } : resolved);
    if (!wrapper) continue;
    if (wrapper.warning !== undefined) { result.warnings.push(wrapper.warning); continue; }
    if (depth >= 10 || --budget.left < 0) {
      result.warnings.push('Shell wrapper limit exceeded');
      continue;
    }
    const native = wrapper.shell === 'powershell' && !powershell?.executable
      ? { ...powershell, executable: wrapper.executable } : powershell;
    const program = wrapper.program;
    if (wrapper.shell === 'powershell' &&
        !POWERSHELL_ARGS_PREFIX.every((flag, i) => flag.toLowerCase() === resolved.args[i]?.toLowerCase())) {
      result.warnings.push('PowerShell startup options differ');
    }
    if (wrapper.shell !== 'posix' &&
        (/["']/.test(segment.raw) || /["']/.test(program) || /^[a-z]:(?![/\\])/i.test(resolved.command))) {
      result.warnings.push('Ambiguous Windows shell text');
    }
    const child = parseList(program, wrapper.shell, native, single, depth + 1, budget, { parent: segment.scope, directories: resolved.directories });
    if (child.writes) result.writes = true;
    if (child.movesHome) result.movesHome = true;
    if (child.unsafeForAllow) result.unsafeForAllow = true;
    if (child.complex) result.complex = true;
    if (child.clearsEnvironment) result.clearsEnvironment = true;
    if (child.hasRedirection) result.hasRedirection = true;
    result.warnings.push(...child.warnings);
    for (const c of child.commands) result.commands.push(single ? c : { ...c, isSubshell: true });
  }
  return result;
}

/** The selected grammar owns the whole input. Callers must refuse warnings. */
export function parseShellCommand(input: string, options: ShellParseOptions = {}, unwrap = true): ParseResult {
  const shell = shellKind(options.shell ?? (process.platform === 'win32' ? 'cmd' : 'sh'));
  const powershell = shell === 'powershell'
    ? { executable: options.shell, ...options.powershell } : options.powershell;
  const result = parseList(input, shell, powershell, unwrap);
  if (result.movesHome && result.commands.some(({ command, args, redirects = [], assignments = [] }) =>
    (command === 'cd' && !args.length) || [command, ...args, ...redirects, ...assignments].some(word => /~|\$\{?(?:CODEBUDDY_)?HOME\b/.test(word)))) {
    result.warnings.push('Unknown home directory');
  }
  return result;
}

/**
 * Check if a bash command string contains dangerous commands.
 */
export function containsDangerousCommand(input: string): { dangerous: boolean; commands: string[] } {
  const result = parseBashCommand(input);
  const found = result.commands
    .map(c => c.command)
    .filter(name => isDangerousCommand(name));

  return { dangerous: result.warnings.length > 0 || found.length > 0, commands: [...new Set(found)] };
}
