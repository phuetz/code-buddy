import { realpathSync, statSync } from 'node:fs';
import { getShellConfiguration } from '../../utils/shell-configuration.js';
import { commandPath, type CommandAnalysis } from '../../security/command-analysis.js';
import { parseShellCommand } from '../../security/bash-parser.js';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { realPathOf } from '../../security/protected-project-paths.js';

/** Resolve existing directories before deciding whether the session may move. */
export function resolveSessionDirectory(command: string, cwd: string, workspaceRoot: string, parsed?: CommandAnalysis): { target: string; inside: boolean } {
  const shell = getShellConfiguration();
  const args = (parsed ?? parseShellCommand(command, { shell: shell.executable })).commands[0]?.args;
  if (!args || args.length > 1) throw new Error('Cannot change directory: expected one path');
  const native = shell.shell === 'powershell';
  const word = args[0] ?? '';
  const home = !args.length || (native ? /^~(?:[/\\]|$)/.test(word) : /^~(?:\/|$)/.test(command.trim().slice(2).trim()));
  const requested = home ? '.' + word.slice(1) : word;
  // Compare full names on both sides: a root left as RUNNER~1 (Windows 8.3)
  // would never contain its own subdirectories.
  const root = realPathOf(workspaceRoot);
  const target = realPathOf(commandPath(home ? homedir() : cwd, native ? requested.replaceAll('\\', '/') : requested).canonical);
  if (!statSync(target).isDirectory()) throw new Error('Cannot change directory: not a directory');
  const child = relative(root, target);
  const inside = child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  // Session rules use the JS realpath of the workspace. It resolves links
  // but can retain a Windows short name, unlike the native comparison above.
  return { target: inside ? join(realpathSync(workspaceRoot), child) : target, inside };
}
