/**
 * Instruction files that reach the system prompt — audit of 2026-10-21,
 * finding 17.
 *
 * `@` imports of CODEBUDDY.md (`@~/…`, `@//…`, `@../…`) and project identity
 * or bootstrap files shipped as symlinks (`.codebuddy/SOUL.md`, `USER.md`…)
 * used to read any file of the host, credential files included, into the
 * prompt sent to the provider. The rule:
 * - a credential file (`classifySecretPath`) is never read;
 * - inside the project root (real path, so a symlink cannot leave it) always;
 * - outside it only when the folder is trusted (`buddy trust`) or the
 *   importing file is the operator's own (`~/.codebuddy`, `~/.claude`).
 */
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { canonicalViaExistingAncestor } from '../security/protected-project-paths.js';
import { exactPath } from '../security/path-comparison.js';
import { isProjectConfigTrusted } from '../security/project-trust-policy.js';
import { classifySecretPath } from '../security/secret-files.js';

function realForm(target: string): string {
  const resolved = path.resolve(target);
  return canonicalViaExistingAncestor(resolved) ?? resolved;
}

function isWithin(candidate: string, root: string): boolean {
  return exactPath(candidate).inside(root);
}

/** The operator's own instruction directories: what they import is theirs. */
export function isOperatorInstructionDir(dir: string, homeDir: string): boolean {
  if (!homeDir) return false;
  const real = realForm(dir);
  return [path.join(homeDir, '.codebuddy'), path.join(homeDir, '.claude')]
    .some((root) => isWithin(real, realForm(root)));
}

/** Default for `allowOutside`: trusted folder, or a file of the operator's own directories. */
export function instructionsMayLeaveProject(projectRoot: string, importingDir: string, homeDir: string): boolean {
  return isProjectConfigTrusted(projectRoot) || isOperatorInstructionDir(importingDir, homeDir);
}

/** Why `filePath` must not enter the prompt, or null when it may. */
export function instructionFileRefusal(filePath: string, projectRoot: string, allowOutside: boolean): string | null {
  const real = realForm(filePath);
  // Automatic prompt loading never inherits the explicit file-tool opt-in.
  // In particular, a repository's .env must not enable credential injection.
  // Check both spellings when they differ (including symlinks). Never
  // reuse a verdict across calls: a link or a credential root can move.
  if (classifySecretPath(filePath).secret || (real !== filePath && classifySecretPath(real).secret)) {
    return 'credential file';
  }
  if (!allowOutside && !isWithin(real, realForm(projectRoot))) {
    return 'outside the project, folder not trusted (`buddy trust`)';
  }
  return null;
}

/**
 * Gate for a project-level instruction file (`<cwd>/.codebuddy/SOUL.md`…):
 * true when it may be read; warns once per refusal otherwise.
 */
export function projectInstructionFileAllowed(filePath: string, cwd: string): boolean {
  if (!fs.existsSync(filePath)) return true;
  const refusal = instructionFileRefusal(filePath, cwd, isProjectConfigTrusted(cwd));
  if (!refusal) return true;
  const key = `${filePath}\u0000${refusal}`;
  if (!warnedFiles.has(key)) {
    warnedFiles.add(key);
    logger.warn(`Instruction file refused (${refusal}): ${filePath}`);
  }
  return false;
}

const warnedFiles = new Set<string>();
