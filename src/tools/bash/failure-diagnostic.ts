/**
 * Observation returned to the model when a sandboxed command exits non-zero.
 *
 * Both streams are kept (stdout used to be dropped whenever stderr existed),
 * a missing `python` names the `python3` that exists, and a failure that
 * declares itself transient says the documented recovery is an unchanged
 * re-run. Banc Hermes 20/10: v18-01 (`python: not found`, exit 127) and
 * v18-09 (`Temporary unavailable: run the same command again`, exit 17, never
 * re-run by Buddy in 3/3 trials).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { missingCommandHint } from '../../utils/toolchain-summary.js';
import { gitCommandHint, NATIVE_GIT_TOOL_GUIDANCE } from '../../utils/git-tool-guidance.js';
import {
  getNativeSandboxAdditionalPaths,
  isUnsafeSandboxRoot,
} from '../../security/native-sandbox.js';

const TRANSIENT = /\b(?:temporar(?:y|ily)\s+unavailable|transient|try again|retry(?:ing)? later|run the same command again)\b/i;

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function safeIsDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function canonicalViaExistingAncestor(targetPath: string): string {
  const suffix: string[] = [];
  let cursor = path.resolve(targetPath);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = fs.existsSync(cursor) ? safeRealpath(cursor) : cursor;
  return suffix.length > 0 ? path.join(base, ...suffix) : base;
}

function extractBlockedWritePath(diagnostic: string, command?: string): string | undefined {
  const patterns: RegExp[] = [
    /cannot create (?:directory |regular file )?['‘"`]?(\/[^'’"`:\n]+)['’"`]?:\s*(?:Read-only file system|Permission denied|Directory nonexistent|No such file or directory|Operation not permitted)/i,
    /cannot touch ['‘"`]?(\/[^'’"`:\n]+)['’"`]?:\s*(?:Read-only file system|Permission denied|No such file or directory|Operation not permitted)/i,
    /tee:\s*['‘"`]?(\/[^'’"`:\n]+)['’"`]?:\s*(?:Read-only file system|Permission denied|No such file or directory|Operation not permitted)/i,
    /(?:EROFS|EACCES|EPERM)[^/\n]*['‘"`](\/[^'’"`\n]+)['’"`]/i,
    /['‘"`]?(\/[^'’"`:\s\n]+)['’"`]?:\s*(?:Read-only file system|EROFS)/i,
  ];
  for (const re of patterns) {
    const match = diagnostic.match(re);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  if (
    command &&
    /(?:Read-only file system|EROFS|Directory nonexistent|No such file or directory|Permission denied|Operation not permitted)/i.test(
      diagnostic,
    )
  ) {
    const redirMatch = command.match(/>{1,2}\s*['"]?(\/[^'"\s;|&)]+)/);
    if (redirMatch?.[1] && diagnostic.includes(redirMatch[1])) {
      return redirMatch[1].trim();
    }
  }
  return undefined;
}

export function outsideWritableRootsHint(
  diagnostic: string,
  source: string,
  cwd?: string,
  command?: string,
): string | undefined {
  if (!/sandbox|landlock|bwrap|bubblewrap|seatbelt|docker/i.test(source)) {
    return undefined;
  }
  if (gitMetadataWriteHint(diagnostic, source, command)) {
    return undefined;
  }
  const targetPath = extractBlockedWritePath(diagnostic, command);
  if (!targetPath) return undefined;
  if (/(?:^|\/)\.(?:git|codebuddy)(?:\/|$)/.test(targetPath)) {
    return undefined;
  }

  const writableRoots = [
    ...new Set([
      '/tmp',
      ...(cwd ? [path.resolve(cwd), safeRealpath(cwd)] : []),
      ...getNativeSandboxAdditionalPaths().flatMap((p) => [path.resolve(p), safeRealpath(p)]),
    ]),
  ];
  const resolvedTarget = path.resolve(targetPath);
  const canonicalTarget = canonicalViaExistingAncestor(resolvedTarget);
  const insideWritable = [resolvedTarget, canonicalTarget].some((candidate) =>
    writableRoots.some((root) => candidate === root || candidate.startsWith(`${root}${path.sep}`)),
  );
  if (insideWritable) return undefined;

  let cursor =
    fs.existsSync(resolvedTarget) && safeIsDirectory(resolvedTarget)
      ? resolvedTarget
      : path.dirname(resolvedTarget);
  while (cursor && !fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const cwdLabel = cwd ? path.resolve(cwd) : 'le dossier de travail (-d)';
  const extraDirs = getNativeSandboxAdditionalPaths().map((p) => path.resolve(p));
  const writableDirsLabel = [cwdLabel, ...extraDirs].join(', ');
  const canSuggestDir =
    Boolean(cursor) &&
    fs.existsSync(cursor) &&
    safeIsDirectory(cursor) &&
    !isUnsafeSandboxRoot(cursor, os.homedir());
  const remedy = canSuggestDir
    ? `Relancez Code Buddy avec --add-dir ${cursor} pour autoriser l'écriture dans ce dossier.`
    : `Créez un dossier dédié et relancez Code Buddy avec --add-dir <dir> (/, $HOME entier et les chemins de secrets restent interdits).`;

  return `[bac bash : écriture refusée sur ${resolvedTarget} — chemin hors des dossiers inscriptibles (${writableDirsLabel} ; /tmp est un brouillon éphémère effacé à chaque appel d'outil, pas un lieu de livrable). ${remedy}]`;
}

export function gitMetadataWriteHint(diagnostic: string, source: string, command?: string): string | undefined {
  if (/sandbox|landlock|bwrap|bubblewrap|seatbelt|docker/i.test(source) && (
    (command && gitCommandHint(command)) ||
    /not a git repository|fatal:.*(?:repository|revision|pathspec)|\.git(?:[\\/]|\b)/i.test(diagnostic)
  )) {
    return NATIVE_GIT_TOOL_GUIDANCE;
  }
  return undefined;
}

export function formatFailedProcessOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  source: string,
  env: NodeJS.ProcessEnv = process.env,
  preview?: string,
  command?: string,
  cwd?: string,
): string {
  const out = stdout.trim();
  const err = stderr.trim();
  const diagnostic = preview ?? (out && err ? `${out}\nSTDERR: ${err}` : err || out || `Command exited with code ${exitCode}`);
  const lines = [diagnostic, `[${source}; exit code ${exitCode}]`];
  const combined = `${out}\n${err}`;
  const gitHint = gitMetadataWriteHint(combined, source, command);
  if (gitHint) lines.push(gitHint);
  const outsideHint = !gitHint ? outsideWritableRootsHint(combined, source, cwd, command) : undefined;
  if (outsideHint) lines.push(outsideHint);
  if (exitCode === 127) {
    const hint = missingCommandHint(err || out, env);
    if (hint) lines.push(hint);
  }
  if (TRANSIENT.test(diagnostic)) {
    lines.push('[hint: the command reports a transient failure; re-run the same command unchanged once before changing anything.]');
  }
  return lines.join('\n');
}
