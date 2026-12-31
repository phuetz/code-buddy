import { realpathSync, statSync } from 'node:fs';
import { getShellConfiguration } from '../../utils/shell-configuration.js';
import { commandPath, type CommandAnalysis } from '../../security/command-analysis.js';
import { parseShellCommand } from '../../security/bash-parser.js';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';

/** Resolve existing directories before deciding whether the session may move. */
export function resolveSessionDirectory(command: string, cwd: string, workspaceRoot: string, parsed?: CommandAnalysis): { target: string; inside: boolean } {
  const shell = getShellConfiguration();
  const args = (parsed ?? parseShellCommand(command, { shell: shell.executable })).commands[0]?.args;
  if (!args || args.length > 1) throw new Error('Cannot change directory: expected one path');
  const native = shell.shell === 'powershell';
  const word = args[0] ?? '';
  const home = !args.length || (native ? /^~(?:[/\\]|$)/.test(word) : /^~(?:\/|$)/.test(command.trim().slice(2).trim()));
  const requested = home ? '.' + word.slice(1) : word;
  const root = realpathSync(workspaceRoot);
  const target = realpathSync(commandPath(home ? homedir() : cwd, native ? requested.replaceAll('\\', '/') : requested).canonical);
  if (!statSync(target).isDirectory()) throw new Error('Cannot change directory: not a directory');
  const child = relative(root, target);
  return { target, inside: child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child) };
}
