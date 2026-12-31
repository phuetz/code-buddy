/**
 * Shell-free launch plan for npm, for "/test" and the desktop installer. The
 * tools of a project go through security/project-tool.ts.
 *
 * On Windows `npm` is a `.cmd` batch file: Node refuses to spawn it without a
 * shell, and `shell: true` is deprecated for that use (DEP0190) and only kills
 * cmd.exe on timeout. So on win32 we run npm's JavaScript entry through
 * `process.execPath` and only fall back to an explicit cmd.exe invocation
 * (verbatim argv) when that entry cannot be found.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface LaunchPlan {
  file: string;
  args: string[];
  /** Only set for the cmd.exe fallback (the argv is passed verbatim). */
  windowsVerbatimArguments?: boolean;
}

function existingFile(candidate: string | undefined): string | null {
  if (!candidate) return null;
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function cmdExeLaunch(commandLine: string): LaunchPlan {
  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

/** `npm <args>` — on win32 through `npm-cli.js` (npm_execpath, else the Node install's own npm). */
export function resolveNpmLaunch(args: string[], platform = process.platform): LaunchPlan {
  if (platform !== 'win32') return { file: 'npm', args };
  const fromEnv = process.env.npm_execpath;
  const candidates = [
    fromEnv && /(?:^|[\\/])npm-cli\.[cm]?js$/i.test(fromEnv) ? fromEnv : undefined,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    const cli = existingFile(candidate);
    if (cli) return { file: process.execPath, args: [cli, ...args] };
  }
  return cmdExeLaunch(`npm ${args.join(' ')}`);
}
