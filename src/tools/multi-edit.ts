/**
 * MultiEdit Tool -- Apply multiple edits to a single file atomically.
 *
 * natively MultiEdit: takes a file path and an array of
 * {old_string, new_string} pairs, applies them all in sequence.
 * If any edit fails to find its old_string, the entire operation is
 * rolled back (atomic).
 */

import { editPreview, previewPrefix } from './tool-preview.js';
import { buildToolApprovalKey } from '../security/tool-policy/approval-scope.js';
import * as path from 'path';
import { ToolResult } from '../types/index.js';
import { ConfirmationService } from '../utils/confirmation-service.js';
import { getCheckpointManager } from '../checkpoints/checkpoint-manager.js';
import { UnifiedVfsRouter } from '../services/vfs/unified-vfs-router.js';
import { generateDiff as sharedGenerateDiff, PROPOSED_CHANGE_PREFIX } from '../utils/diff-generator.js';
import { maybeReviewGatedWrite } from './review-gate-helper.js';
import { recordAgentFileModification } from '../checkpoints/agent-write-ledger.js';
import { checkGeneratedCode } from './generated-code-check.js';
import { logger } from '../utils/logger.js';
import { adaptNewStrEol, readEditableText } from '../utils/edit-safety.js';

/**
 * A single edit operation: find old_string and replace with new_string.
 */
export interface SingleFileEdit {
  old_string: string;
  new_string: string;
}

/**
 * MultiEditTool applies multiple string replacements to a single file
 * in one atomic operation. All edits succeed or none are applied.
 */
export class MultiEditTool {
  private confirmationService = ConfirmationService.getInstance();
  private checkpointManager = getCheckpointManager();
  private vfs = UnifiedVfsRouter.Instance;
  private baseDirectory: string = process.cwd();

  /**
   * Set the base directory for path resolution.
   */
  setBaseDirectory(dir: string): void {
    this.baseDirectory = path.resolve(dir);
  }

  /**
   * Execute multiple edits on a single file atomically.
   *
   * @param filePath - Path to the file to edit
   * @param edits - Array of {old_string, new_string} pairs to apply in order
   * @returns ToolResult with diff output on success, or error details on failure
   */
  async execute(filePath: string, edits: SingleFileEdit[]): Promise<ToolResult> {
    // ── Validate inputs ───────────────────────────────────────────
    if (!filePath || typeof filePath !== 'string') {
      return { success: false, error: 'file_path is required and must be a string' };
    }

    if (!Array.isArray(edits) || edits.length === 0) {
      return { success: false, error: 'edits must be a non-empty array of {old_string, new_string} pairs' };
    }

    for (const [i, edit] of edits.entries()) {
      if (typeof edit.old_string !== 'string') {
        return { success: false, error: `Edit #${i + 1}: old_string must be a string` };
      }
      // '' is "found" at offset 0 and would silently prepend new_string.
      if (edit.old_string === '') {
        return { success: false, error: `Edit #${i + 1}: old_string must not be empty` };
      }
      if (typeof edit.new_string !== 'string') {
        return { success: false, error: `Edit #${i + 1}: new_string must be a string` };
      }
      if (edit.old_string === '') {
        return {
          success: false,
          error: `Edit #${i + 1}: old_string must not be empty (an empty string matches at every position). No changes were applied.`,
        };
      }
    }

    // ── Resolve and validate path ─────────────────────────────────
    // An in-place edit reads AND writes: both rule sets apply.
    const readValidation = this.vfs.resolvePath(filePath, this.baseDirectory, 'read');
    const pathValidation = readValidation.valid
      ? this.vfs.resolvePath(filePath, this.baseDirectory, 'write')
      : readValidation;
    if (!pathValidation.valid) {
      return { success: false, error: pathValidation.error };
    }
    const resolvedPath = pathValidation.resolved;

    if (!(await this.vfs.exists(resolvedPath))) {
      return { success: false, error: `File not found: ${filePath}` };
    }

    // ── Read original content ─────────────────────────────────────
    let originalContent: string;
    try {
      const readResult = await readEditableText(this.vfs, resolvedPath, filePath);
      if (!readResult.ok) {
        return { success: false, error: readResult.error };
      }
      originalContent = readResult.text;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, error: `Failed to read file: ${msg}` };
    }

    // ── Dry-run: apply all edits in memory, checking each ─────────
    let content = originalContent;

    for (const [i, edit] of edits.entries()) {
      const { old_string, new_string } = edit;

      if (!content.includes(old_string)) {
        return {
          success: false,
          error: `Edit #${i + 1} failed: old_string not found in file.\n` +
            `  old_string: "${previewPrefix(editPreview(old_string, content, originalContent).request, 80)}"\n` +
            `  file: ${filePath}\n` +
            `No changes were applied (atomic rollback).`,
        };
      }

      const occurrences = content.split(old_string).length - 1;
      if (occurrences > 1) {
        return {
          success: false,
          error: `Edit #${i + 1} failed: ${occurrences} occurrences de old_string : ajoute du contexte pour la rendre unique.\n` +
            `  old_string: "${previewPrefix(editPreview(old_string, content, originalContent).request, 80)}"\n` +
            `  file: ${filePath}\n` +
            `No changes were applied (atomic rollback).`,
        };
      }

      // Exactly one occurrence here (ambiguity refused above). Use a
      // replacement FUNCTION so `$`-patterns in new_string ($&, $$, $`, $', $n)
      // are inserted verbatim — passing it as a string would let String.replace
      // expand them and corrupt the edit (e.g. "$&" would insert the matched
      // text, "$`" the whole preceding file).
      // Fichier CRLF : un new_string en LF prend les fins de ligne de la zone.
      const adapted = adaptNewStrEol(new_string, old_string, content);
      content = content.replace(old_string, () => adapted);
    }

    // ── If content unchanged, skip write ──────────────────────────
    if (content === originalContent) {
      return {
        success: true,
        output: `No changes needed -- all edits resulted in identical content.`,
      };
    }

    const codeCheck = checkGeneratedCode([{ displayPath: filePath, baseContent: originalContent, newContent: content }]);
    if (codeCheck.blocked) {
      return { success: false, error: codeCheck.error };
    }

    // ── Generate diff for confirmation preview ────────────────────
    const oldLines = originalContent.split('\n');
    const newLines = content.split('\n');
    const previewDiff = sharedGenerateDiff(oldLines, newLines, filePath, { summaryPrefix: PROPOSED_CHANGE_PREFIX });

    // ── Request confirmation if needed ────────────────────────────
    const sessionFlags = this.confirmationService.getSessionFlags();
    if (!sessionFlags.fileOperations && !sessionFlags.allOperations) {
      const confirmationResult = await this.confirmationService.requestConfirmation(
        {
          operation: `Multi-edit (${edits.length} edits)`,
          filename: filePath,
          showVSCodeOpen: false,
          approvalKey: buildToolApprovalKey('file', { path: resolvedPath, before: originalContent, after: content }, process.cwd()),
          content: previewDiff.diff,
        },
        'file'
      );

      if (!confirmationResult.confirmed) {
        return {
          success: false,
          error: confirmationResult.feedback || 'Multi-edit cancelled by user',
          actionDecision: confirmationResult.actionDecision,
        };
      }
    }

    // ── Diff-review gate (after the user confirmation above) ──────
    // The dry-run already resolved every edit to FULL resulting content —
    // exactly what the gate reviews. When gated, the review transaction
    // takes its own checkpoint and writes; the legacy path below is skipped.
    const gate = await maybeReviewGatedWrite({
      baseDirectory: this.baseDirectory,
      resolvedPath,
      displayPath: filePath,
      newContent: content,
      intent: `multi_edit (${edits.length} edit${edits.length > 1 ? 's' : ''}) on ${filePath}`,
      originLabel: 'multi_edit',
    });
    if (gate.gated && !gate.ok) {
      return { success: false, error: gate.error, actionDecision: gate.actionDecision };
    }
    const gatedSummary = gate.gated && gate.ok ? gate.summary : null;

    if (!gate.gated) {
      // ── Create checkpoint before writing ────────────────────────
      let preCheckpointId: string | undefined;
      try {
        preCheckpointId = this.checkpointManager.checkpointBeforeEdit(resolvedPath)?.id;
      } catch (err) {
        logger.warn('Failed to create checkpoint for multi-edit', {
          file: filePath,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // ── Write the final content ─────────────────────────────────
      try {
        await this.vfs.writeFile(resolvedPath, content, 'utf-8');
      } catch (error: unknown) {
        if (preCheckpointId) {
          this.checkpointManager.discardCheckpointIfUnchanged?.(preCheckpointId);
        }
        const msg = error instanceof Error ? error.message : String(error);
        return { success: false, error: `Failed to write file: ${msg}` };
      }
    }
    recordAgentFileModification(resolvedPath);

    // ── Build summary ─────────────────────────────────────────────
    const lineDiff = newLines.length - oldLines.length;
    const lineDiffStr = lineDiff === 0
      ? 'same line count'
      : `${lineDiff > 0 ? '+' : ''}${lineDiff} lines`;

    const summary = [
      `Applied ${edits.length} edit${edits.length > 1 ? 's' : ''} to ${filePath} (${lineDiffStr})`,
      '',
      sharedGenerateDiff(oldLines, newLines, filePath).diff,
      ...(gatedSummary ? ['', gatedSummary] : []),
    ].join('\n') + codeCheck.warning;

    return {
      success: true,
      output: summary,
    };
  }
}

// ── Singleton accessor ──────────────────────────────────────────────
let multiEditToolInstance: MultiEditTool | null = null;

export function getMultiEditTool(): MultiEditTool {
  if (!multiEditToolInstance) {
    multiEditToolInstance = new MultiEditTool();
  }
  return multiEditToolInstance;
}

export function resetMultiEditTool(): void {
  multiEditToolInstance = null;
}
