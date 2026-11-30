/**
 * Cloud task inputs that reach the host — audit of 2026-10-21, findings 2 and 4.
 *
 * - `contextFiles` are pasted verbatim into the provider-bound prompt, with no
 *   tool approval in between. They are therefore confined to the workspace root
 *   (realpath on both sides, so a symlink cannot leave it) and refused when
 *   they are credential files, exactly like the direct file readers.
 * - `environment` used to be written into the server's own `process.env`
 *   (provider base URL, `JWT_SECRET`…), for every later request. Tools of a
 *   cloud task run in the server process, so there is no task-scoped
 *   environment to hand them: a non-empty `environment` is refused.
 */
import * as fs from 'fs';
import * as path from 'path';
import { checkSecretFileAccess } from '../security/secret-files.js';

export type ContextFileVerdict =
  | { ok: true; path: string }
  | { ok: false; reason: string };

function realpathOrResolve(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Resolve one `contextFiles` entry against the workspace root, or say why it is refused. */
export function resolveCloudContextFile(filePath: unknown, workspaceRoot: string = process.cwd()): ContextFileVerdict {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    return { ok: false, reason: 'not a non-empty string' };
  }
  const root = realpathOrResolve(workspaceRoot);
  const lexical = path.resolve(root, filePath);
  const real = realpathOrResolve(lexical);
  if (!isInside(lexical, root) || !isInside(real, root)) {
    return { ok: false, reason: 'outside the workspace' };
  }
  for (const candidate of new Set([lexical, real])) {
    const secret = checkSecretFileAccess(candidate, 'read');
    if (secret.secret) return { ok: false, reason: 'credential or secret file' };
  }
  return { ok: true, path: real };
}

/** Every refused entry with its reason; empty when all entries are acceptable. */
export function refusedCloudContextFiles(
  files: readonly unknown[],
  workspaceRoot: string = process.cwd(),
): Array<{ file: string; reason: string }> {
  const refused: Array<{ file: string; reason: string }> = [];
  for (const file of files) {
    const verdict = resolveCloudContextFile(file, workspaceRoot);
    if (!verdict.ok) refused.push({ file: String(file), reason: verdict.reason });
  }
  return refused;
}

export const CLOUD_TASK_ENVIRONMENT_REFUSAL =
  'environment is not supported: cloud task tools run in the server process, which has no task-scoped environment';

/** True when a task carries environment variables (an empty object is accepted and ignored). */
export function hasCloudTaskEnvironment(environment: unknown): boolean {
  return !!environment && typeof environment === 'object' && Object.keys(environment).length > 0;
}
