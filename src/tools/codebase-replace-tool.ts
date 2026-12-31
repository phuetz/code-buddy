import { cleanPreviewValue, maskKeyLines } from './tool-preview.js';
/**
 * Codebase-wide Find & Replace Tool
 *
 * Searches across files using ripgrep and applies replacements.
 * Supports text and regex patterns, dry-run preview, and safety limits.
 */

import { currentTurnSignal, TURN_CANCELLED_FEEDBACK } from '../utils/turn-cancellation.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { getRipgrepPath } from '../utils/ripgrep-path.js';
import { sessionDirectory } from '../workspace/workspace-isolation.js';
import { rootForms } from '../security/protected-project-paths.js';
import { checkSecretFileAccess } from '../security/secret-files.js';
import { writeGuardRefusal } from '../security/write-guard.js';
import { binaryRefusalMessage, decodeStrictUtf8 } from '../utils/edit-safety.js';

const execFileAsync = promisify(execFile);

// ============================================================================
// Types
// ============================================================================

export interface CodebaseReplaceOptions {
  /** File pattern (glob), default all files */
  glob?: string;
  /** Treat searchPattern as regex */
  isRegex?: boolean;
  /** Preview only without modifying files */
  dryRun?: boolean;
  /** Maximum number of files to modify (safety limit), default 50 */
  maxFiles?: number;
}

export interface CodebaseReplaceResult {
  /** Number of files changed */
  filesChanged: number;
  /** Total replacements made */
  totalReplacements: number;
  /** Per-file breakdown */
  changes: { file: string; count: number }[];
  /** Preview text (for dryRun mode) */
  preview?: string;
  /** Écritures refusées par la garde (chemin protégé ou test verrouillé). */
  refusals?: string[];
}

// ============================================================================
// Core Function
// ============================================================================

/**
 * Perform a codebase-wide find & replace.
 *
 * @param searchPattern - Text or regex pattern to search for
 * @param replacement - Replacement string ($1, $2 etc. supported for regex)
 * @param options - Configuration options
 * @returns Result with files changed, total replacements, and per-file breakdown
 */
export async function codebaseReplace(
  searchPattern: string,
  replacement: string,
  options: CodebaseReplaceOptions = {}
): Promise<CodebaseReplaceResult> {
  const {
    glob = '**/*',
    isRegex = false,
    dryRun = false,
    maxFiles = 50,
  } = options;

  if (!searchPattern) {
    throw new Error('searchPattern is required');
  }

  // Enumerate names before asking ripgrep to inspect content. A direct `rg -l`
  // over `.` would read secret files even if the returned names were filtered.
  const rgGlobs: string[] = [];
  if (glob !== '**/*') {
    rgGlobs.push('--glob', glob);
  }

  // Exclude common non-text directories
  rgGlobs.push('--glob', '!node_modules');
  rgGlobs.push('--glob', '!.git');
  rgGlobs.push('--glob', '!dist');
  rgGlobs.push('--glob', '!build');
  rgGlobs.push('--glob', '!*.min.*');
  rgGlobs.push('--glob', '!.codebuddy/screenshots');
  rgGlobs.push('--glob', '!.codebuddy/tool-results');

  const signal = currentTurnSignal();
  const cwd = sessionDirectory();
  let matchingFiles: string[];
  try {
    const rg = getRipgrepPath();
    const { stdout: fileList } = await execFileAsync(rg, ['--files', '-0', '--no-messages', ...rgGlobs, '.'], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    const safeFiles = fileList.split('\0').filter((file) =>
      file.length > 0 && !checkSecretFileAccess(path.resolve(cwd, file), 'read').secret,
    );
    matchingFiles = [];
    // Keep each argv below OS limits, and retain ripgrep's regex semantics.
    for (let index = 0; index < safeFiles.length; index += 200) {
      const flags = ['-l', '-0', '--no-messages'];
      if (!isRegex) flags.push('-F');
      flags.push('--', searchPattern, ...safeFiles.slice(index, index + 200));
      try {
        const { stdout } = await execFileAsync(rg, flags, { cwd, maxBuffer: 1024 * 1024, signal });
        matchingFiles.push(...stdout.split('\0').filter(Boolean));
      } catch (error: unknown) {
        if ((error as { code?: number }).code !== 1) throw error;
      }
    }
  } catch (error: unknown) {
    if (signal?.aborted) throw new Error(TURN_CANCELLED_FEEDBACK);
    // rg returns exit code 1 when no matches found
    const exitCode = (error as { code?: number }).code;
    if (exitCode === 1) {
      const result: CodebaseReplaceResult = { filesChanged: 0, totalReplacements: 0, changes: [] };
      if (dryRun) {
        result.preview = 'No matches found.';
      }
      return result;
    }
    throw error;
  }

  // The rest is synchronous: either every file is written, or none.
  if (signal?.aborted) throw new Error(TURN_CANCELLED_FEEDBACK);

  // Safety check: too many files
  if (matchingFiles.length > maxFiles) {
    throw new Error(
      `Too many files match (${matchingFiles.length} > maxFiles limit of ${maxFiles}). ` +
      `Narrow your search with the glob option or increase maxFiles.`
    );
  }

  const changes: { file: string; count: number }[] = [];
  let totalReplacements = 0;
  const previewLines: string[] = [];
  const refusals: string[] = [];
  const guardRoots = rootForms(cwd);

  // Build the regex for replacement
  let regex: RegExp;
  if (isRegex) {
    try {
      // 'm': anchors are line-based, like ripgrep's file selection and the dry-run preview.
      regex = new RegExp(searchPattern, 'gm');
    } catch (err) {
      throw new Error(`Invalid regex pattern: ${(err as Error).message}`);
    }
  } else {
    // Escape for literal replacement
    const escaped = searchPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    regex = new RegExp(escaped, 'g');
  }
  // Literal mode writes the replacement verbatim: a function bypasses the
  // `$&`, `$'`, `` $` ``, `$$` and `$n` patterns of String.prototype.replace.
  const applyReplacement = (text: string): string =>
    isRegex ? text.replace(regex, replacement) : text.replace(regex, () => replacement);

  for (const file of matchingFiles) {
    const filePath = path.resolve(cwd, file);
    if (checkSecretFileAccess(filePath, 'read').secret) continue;

    // Skip binary files
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 5 * 1024 * 1024) {
        logger.debug(`Skipping large file: ${file} (${Math.round(stat.size / 1024)}KB)`);
        continue;
      }
    } catch {
      continue;
    }

    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(filePath);
    } catch {
      continue; // Skip files that can't be read (binary, permissions, etc.)
    }

    // Check if file is binary (contains null bytes)
    if (bytes.includes(0)) {
      continue;
    }

    // Strict UTF-8 only: a lossy decode would rewrite invalid bytes as U+FFFD.
    const content = decodeStrictUtf8(bytes);
    if (content === null) {
      regex.lastIndex = 0;
      if (regex.test(bytes.toString('utf-8'))) {
        refusals.push(binaryRefusalMessage(file));
      }
      regex.lastIndex = 0;
      continue;
    }

    // Count matches
    const matches = content.match(regex);
    if (!matches || matches.length === 0) {
      continue;
    }

    const count = matches.length;

    if (dryRun) {
      // Show preview of changes
      const lines = content.split('\n');
      const safe = maskKeyLines(lines);
      let previewCount = 0;
      for (let i = 0; i < lines.length && previewCount < 3; i++) {
        const line = lines[i];
        if (line === undefined) {
          continue;
        }
        if (regex.test(line)) {
          regex.lastIndex = 0; // Reset after test
          const before = cleanPreviewValue(safe[i]!).trim();
          const after = safe[i] === line ? cleanPreviewValue(applyReplacement(line)).trim() : before;
          previewLines.push(`  ${file}:${i + 1}`);
          previewLines.push(`    - ${before}`);
          previewLines.push(`    + ${after}`);
          previewCount++;
        }
        regex.lastIndex = 0; // Reset for next iteration
      }
      if (count > 3) {
        previewLines.push(`    ... and ${count - 3} more replacements in this file`);
      }
    } else {
      // Actually perform replacement
      if (checkSecretFileAccess(filePath, 'read').secret) continue;
      const guard = writeGuardRefusal({
        resolvedPath: filePath,
        workspaceRoots: guardRoots,
        access: 'write',
        displayPath: file,
      });
      if (guard) {
        refusals.push(guard.error);
        continue;
      }
      const newContent = applyReplacement(content);
      fs.writeFileSync(filePath, newContent, 'utf-8');
    }

    changes.push({ file, count });
    totalReplacements += count;
  }

  const result: CodebaseReplaceResult = {
    filesChanged: changes.length,
    totalReplacements,
    changes,
    ...(refusals.length > 0 ? { refusals } : {}),
  };

  if (dryRun) {
    result.preview = previewLines.length > 0
      ? `Dry run preview (${totalReplacements} replacements in ${changes.length} files):\n\n${previewLines.join('\n')}`
      : 'No matches found.';
  }

  logger.info(`Codebase replace: ${totalReplacements} replacements in ${changes.length} files${dryRun ? ' (dry run)' : ''}`, { source: 'CodebaseReplace' });

  return result;
}

/**
 * Format a CodebaseReplaceResult for display.
 */
export function formatReplaceResult(result: CodebaseReplaceResult): string {
  if (result.preview) {
    return result.preview;
  }

  const refusalBlock = result.refusals?.length ? result.refusals.join('\n') : '';

  if (result.filesChanged === 0) {
    return refusalBlock || 'No matches found.';
  }

  const lines: string[] = [
    `Replaced ${result.totalReplacements} occurrence(s) in ${result.filesChanged} file(s):`,
    '',
  ];

  for (const change of result.changes) {
    lines.push(`  ${change.file}: ${change.count} replacement(s)`);
  }

  if (refusalBlock) {
    lines.push('', refusalBlock);
  }

  return lines.join('\n');
}
