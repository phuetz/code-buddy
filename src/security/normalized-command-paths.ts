import programs from '../config/data/windows-programs.json' with { type: 'json' };
import { operatorOnlyEnvValue } from './operator-env-snapshot.js';
import path from 'node:path';
import { getConfiguredCodeBuddyHome } from '../utils/codebuddy-home.js';
import { getHomeDirectories } from './secret-files.js';
import { pathForPlatform } from './path-comparison.js';

/** Extra spellings for static matching; runtime expansion still needs OS isolation. */
export function normalizeCommandPaths(command: string): string {
  return command.replace(/\/[^\s"'`;&|<>()]*/g, (part) => path.posix.normalize(part));
}

/** One program token, already separated from its arguments. */
export function programName(token: string): string {
  const path = token.trim().replace(/^(['"])(.*)\1$/, '$2');
  return (path.replace(/^[a-z]:/i, '').split(/[/\\]/).filter(Boolean).at(-1) ?? path).replace(/\.(?:exe|com|bat|cmd|ps1)$/i, '').toLowerCase();
}

// Only the operator's startup snapshot can replace the common program list.
const common = operatorOnlyEnvValue('CODEBUDDY_WINDOWS_PROGRAMS')?.toLowerCase().split(/[, ]+/) ?? programs.common;

export function isLiteralWindowsProgram(token: string, cmd: boolean): boolean {
  const name = token.toLowerCase();
  return /^[a-z0-9_][a-z0-9_.-]*$/.test(name) &&
    (common.includes(name) || (/\.(exe|cmd)$/.test(name) && common.includes(programName(name))) || (cmd ? programs.cmd : programs.powershell).includes(name));
}

/** The source and the parser must agree on every word and every boundary. */
export function literalWindowsList(input: string, cmd: boolean, commands: { command: string; args: string[] }[]): boolean {
  if (/[^ -~\p{L}]/u.test(input)) return false;
  const parts = input.split(cmd ? /&&|\|\|?/ : /\|/);
  return parts.length === commands.length && parts.every((part, i) => {
    const { command, args } = commands[i]!;
    const text = part.trim();
    const name = text.split(' ', 1)[0]!;
    if (!isLiteralWindowsProgram(name, cmd) || programName(name) !== programName(command)) return false;
    const word = / +(?:"([\p{L}\d_.:/@\\=, ~()'+-]+)"|'((?:[\p{L}\d_.:/@\\=, ~()+-]|'')+)'|([\p{L}\d_.:/@\\=~-]+))(?= |$)/uy;
    word.lastIndex = name.length;
    return args.every(arg => {
      const match = word.exec(text);
      if (!match || (cmd && match[2]) || (match[1] ?? match[2]?.replaceAll("''", "'") ?? match[3]) !== arg) return false;
      if (/^[a-z]:(?![/\\])|^\/$|\\$/i.test(arg) || (!cmd && match[3]?.startsWith('@'))) return false;
      if (arg.startsWith('~')) return !cmd && name.toLowerCase() === 'cd' && args.length === 1 && /^~(?:[/\\]|$)/.test(arg);
      if (!/[,=]/.test(arg) || ((match[1] || match[2]) && (cmd || arg.includes(' ')))) return true;
      return /^(git|node|rg|python3?|dotnet|go|cargo)(\.exe)?$/i.test(name) && /^--[\w-]+=[\p{L}\d_./:\\@-]+$/u.test(arg);
    }) && word.lastIndex === text.length;
  });
}

// Only simplify unambiguous POSIX lines. Other text stays verbatim for review.
export function joinCommandLines(text: string, shell = process.platform === 'win32' ? 'cmd' : 'sh'): string {
  if (!text.includes('\\\n') || /["'#]/.test(text) || !/^(bash|sh|dash|ash|zsh|ksh|mksh)$/.test(programName(shell))) return text;
  return text.replace(/\\\\|\\\n/g, part => part === '\\\n' ? '' : part);
}

/**
 * Replace `~`, `$HOME`, `${HOME}` with the home directory (POSIX shells).
 * Only the forms a shell would expand to the home directory are handled.
 */
export function expandHomeReferences(command: string, platform: NodeJS.Platform = process.platform): string {
  const profile = getConfiguredCodeBuddyHome();
  const expanded = profile
    ? command.replace(/\$\{CODEBUDDY_HOME\}|\$CODEBUDDY_HOME(?![A-Za-z0-9_])/g, () => pathForPlatform(platform).resolve(profile))
    : command;
  const home = getHomeDirectories(platform)[0];
  if (!home) return expanded;
  return expanded
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME(?![A-Za-z0-9_])/g, home)
    .replace(/(^|[\s'"=:(])~(?=[\\/]|$|[\s'";|&)])/g, (_m, lead: string) => `${lead}${home}`);
}

// An additional spelling for refusals only. Never execute this text.
export function foldedCommand(command: string): string {
  return command.replace(/[\\\x60]\r?\n/g, '');
}
