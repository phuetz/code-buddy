import { cleanPreviewValue, maskKeyLines, previewLines, previewPrefix } from './tool-preview.js';
import * as path from "path";
import { ToolResult, EditorCommand, getErrorMessage } from "../types/index.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import { getPermissionModeManager } from '../security/permission-modes.js';
import { buildToolApprovalKey } from '../security/tool-policy/approval-scope.js';
import { Disposable, registerDisposable } from "../utils/disposable.js";
import { logger } from "../utils/logger.js";
import {
  findBestFuzzyMatch,
  suggestWhitespaceFixes,
} from "../utils/fuzzy-match.js";
import { editMismatchEvidence, explainEditMismatch, hasAppliedBlock } from '../utils/edit-diagnostics.js';
import { multiStrategyMatch } from "../utils/multi-strategy-match.js";
import { UnifiedVfsRouter } from "../services/vfs/unified-vfs-router.js";
import { diffHeaderPath, generateDiff as sharedGenerateDiff, PROPOSED_CHANGE_PREFIX } from "../utils/diff-generator.js";
import { detectOmissionPlaceholders, formatOmissionError } from "./omission-placeholder-detector.js";
import { maybeReviewGatedWrite } from "./review-gate-helper.js";
import { recordAgentFileModification } from "../checkpoints/agent-write-ledger.js";
import { postWriteSyntaxWarning } from "./post-write-syntax-check.js";
import { checkGeneratedCode } from "./generated-code-check.js";
import { adaptNewStrEol, readEditableText, usesCrlf } from "../utils/edit-safety.js";
import { getWorkspaceIsolation } from '../workspace/workspace-isolation.js';
import { createHash } from 'crypto';

/** Leading whitespace of the first non-blank line, or null for blank text. */
function firstIndent(text: string): string | null {
  for (const line of text.split('\n')) {
    if (line.trim() !== '') return /^[ \t]*/.exec(line)?.[0] ?? '';
  }
  return null;
}

/**
 * Re-base `replacement` from the indentation of what the model searched for
 * onto the indentation of the block actually matched, keeping the relative
 * indentation of nested lines. A replacement that already carries the
 * block's indentation is left as is.
 */
function rebaseIndentation(searched: string, matched: string, replacement: string): string {
  const from = firstIndent(searched);
  const to = firstIndent(matched);
  const current = firstIndent(replacement);
  if (from === null || to === null || current === null || from === to) return replacement;
  if (to !== '' && current.startsWith(to) && !from.startsWith(to)) return replacement;
  return replacement
    .split('\n')
    .map((line) => (line.trim() !== '' && line.startsWith(from) ? to + line.slice(from.length) : line))
    .join('\n');
}

/**
 * Text Editor Tool
 *
 * Provides safe file viewing and editing operations with:
 * - Path validation and resolution via VFS router
 * - User confirmation for write operations
 * - Fuzzy matching for string replacements (90% similarity threshold)
 * - Edit history with undo capability
 * - Unified diff output for all modifications
 *
 * All write operations (create, strReplace, insert, replaceLines) require
 * user confirmation unless session-level file operation approval is granted.
 */
export class TextEditorTool implements Disposable {
  private editHistory: EditorCommand[] = [];
  /** Paths create_file wrote in this session → hash of the bytes written. */
  private selfWritten = new Map<string, string>();
  private appliedReplacements = new Map<string, string>();
  private confirmationService = ConfirmationService.getInstance();
  private baseDirectory: string = process.cwd();
  private vfs = UnifiedVfsRouter.Instance;

  private shouldReviewFileChange(): boolean {
    // The central default gate defers to this real diff in interactive mode.
    // Broad flags cannot suppress it, even if a hook or another task sets one.
    const interactiveDefault = process.stdin.isTTY && process.env.CODEBUDDY_HEADLESS !== 'true'
      && getPermissionModeManager().getMode() === 'default';
    const flags = this.confirmationService.getSessionFlags();
    return !!interactiveDefault || (!flags.fileOperations && !flags.allOperations);
  }

  constructor() {
    registerDisposable(this);
  }

  /**
   * Clean up resources
   */
  dispose(): void {
    this.editHistory = [];
    this.appliedReplacements.clear();
  }

  /**
   * Set the base directory for path validation
   */
  setBaseDirectory(dir: string): void {
    this.baseDirectory = path.resolve(dir);
  }

  /**
   * View file contents or directory listing
   *
   * @param filePath - Absolute or relative path to file/directory
   * @param viewRange - Optional [startLine, endLine] tuple for partial view (1-indexed)
   * @returns File contents with line numbers, or directory listing, or error
   *
   * @example
   * // View entire file (up to 500 lines shown inline)
   * await editor.view('src/index.ts');
   *
   * // View specific line range
   * await editor.view('src/index.ts', [10, 25]);
   */
  /**
   * An in-place edit both READS (matching, error context) and WRITES the file:
   * it must pass the read rules (credential files are never read) AND the write
   * rules (the system whitelist is read-only outside tmp).
   */
  private resolveForEdit(filePath: string): { valid: boolean; resolved: string; error?: string } {
    const read = this.vfs.resolvePath(filePath, this.baseDirectory, 'read');
    if (!read.valid) return read;
    return this.vfs.resolvePath(filePath, this.baseDirectory, 'write');
  }

  /**
   * Workspace-relative name for observations (banc Hermes 20/10, v18-05: an
   * absolute header was copied into an answer that required a relative path).
   * Outside the project, the path the caller supplied is kept.
   */
  private displayPath(resolvedPath: string, requested: string): string {
    const base = path.resolve(this.baseDirectory);
    const relative = path.relative(base, path.resolve(resolvedPath));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return requested;
    return relative;
  }

  async view(
    filePath: string,
    viewRange?: [number, number]
  ): Promise<ToolResult> {
    try {
      if (viewRange && (!Number.isInteger(viewRange[0]) || !Number.isInteger(viewRange[1])
        || viewRange[0] < 1 || viewRange[1] < viewRange[0])) {
        return { success: false, error: 'Invalid view range: use 1-based integer line numbers with end >= start (for example [1, 40]).' };
      }
      const pathValidation = this.vfs.resolvePath(filePath, this.baseDirectory);
      if (!pathValidation.valid) {
        return { success: false, error: pathValidation.error };
      }
      const resolvedPath = pathValidation.resolved;

      if (await this.vfs.exists(resolvedPath)) {
        const stats = await this.vfs.stat(resolvedPath);

        if (stats.isDirectory()) {
          const files = await this.vfs.readdir(resolvedPath);
          return {
            success: true,
            output: `Directory contents of ${filePath}:\n${files.join("\n")}`,
          };
        }

        const content = await this.vfs.readFile(resolvedPath, "utf-8");
        const lines = maskKeyLines(content.split("\n"));

        if (viewRange) {
          const [start, end] = viewRange;
          const selectedLines = lines.slice(start - 1, end);
          const numberedLines = selectedLines
            .map((line, idx) => `${start + idx}: ${cleanPreviewValue(line)}`)
            .join("\n");

          return {
            success: true,
            output: `Lines ${start}-${end} of ${this.displayPath(resolvedPath, filePath)}:\n${numberedLines}`,
          };
        }

        const totalLines = lines.length;
        const maxFullDisplayLines = 500;
        const headDisplayLines = 400;
        const tailDisplayLines = 100;

        if (totalLines <= maxFullDisplayLines) {
          const numberedLines = lines
            .map((line, idx) => `${idx + 1}: ${cleanPreviewValue(line)}`)
            .join("\n");
          return {
            success: true,
            output: `Contents of ${this.displayPath(resolvedPath, filePath)}:\n${numberedLines}`,
          };
        }

        // For very large files, keep both start and end context.
        const headLines = lines.slice(0, headDisplayLines)
          .map((line, idx) => `${idx + 1}: ${cleanPreviewValue(line)}`)
          .join("\n");
        const tailStartLine = totalLines - tailDisplayLines + 1;
        const tailLines = lines.slice(-tailDisplayLines)
          .map((line, idx) => `${tailStartLine + idx}: ${cleanPreviewValue(line)}`)
          .join("\n");
        const omitted = totalLines - headDisplayLines - tailDisplayLines;
        const omittedStart = headDisplayLines + 1;
        const omittedEnd = totalLines - tailDisplayLines;

        return {
          success: true,
          output: `Contents of ${this.displayPath(resolvedPath, filePath)} (${totalLines} lines):\n${headLines}\n\n... +${omitted} lines omitted (lines ${omittedStart}-${omittedEnd}; use start_line/end_line to view specific sections) ...\n\n${tailLines}`,
        };
      } else {
        return {
          success: false,
          error: `File or directory not found: ${filePath}`,
        };
      }
    } catch (error: unknown) {
      return {
        success: false,
        error: `Error viewing ${filePath}: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Replace text in a file using exact or fuzzy matching
   *
   * Uses a 90% similarity threshold for fuzzy matching when exact match fails,
   * allowing tolerance for minor whitespace differences.
   *
   * @param filePath - Path to the file to edit
   * @param oldStr - Text to find and replace
   * @param newStr - Replacement text
   * @param replaceAll - If true, replaces all occurrences; otherwise old_str must be unique (several matches are refused)
   * @returns Unified diff showing the changes, or error with suggestions
   *
   * @example
   * // Replace single occurrence
   * await editor.strReplace('file.ts', 'oldText', 'newText');
   *
   * // Replace all occurrences
   * await editor.strReplace('file.ts', 'oldText', 'newText', true);
   */
  async strReplace(
    filePath: string,
    oldStr: string,
    newStr: string,
    replaceAll: boolean = false
  ): Promise<ToolResult> {
    try {
      const pathValidation = this.resolveForEdit(filePath);
      if (!pathValidation.valid) {
        return { success: false, error: pathValidation.error };
      }
      const resolvedPath = pathValidation.resolved;

      if (!(await this.vfs.exists(resolvedPath))) {
        return {
          success: false,
          error: `File not found: ${filePath}`,
        };
      }

      const readResult = await readEditableText(this.vfs, resolvedPath, filePath);
      if (!readResult.ok) {
        return { success: false, error: readResult.error };
      }
      const content = readResult.text;

      // An empty old_str "matches" at every position: it would prepend new_str
      // (or, with replace_all, interleave it between every character). Only an
      // empty file may be filled that way.
      if (oldStr === '' && content.length > 0) {
        return {
          success: false,
          error:
            `old_str is empty, so nothing in ${filePath} identifies where to edit; the file was not changed. ` +
            'Run view_file, then copy the exact lines to change (or a unique anchor line to insert after) into old_str, ' +
            'and put the full replacement, anchor included, in new_str.',
        };
      }

      // Models send LF. On a consistently CRLF file, match and write with
      // CRLF; otherwise the edited lines lose their \r (mixed line endings).
      if (content.includes('\r\n') && !/(^|[^\r])\n/.test(content)) {
        if (!oldStr.includes('\r')) oldStr = oldStr.replace(/\n/g, '\r\n');
        if (!newStr.includes('\r')) newStr = newStr.replace(/\n/g, '\r\n');
      }

      const replacementKey = JSON.stringify([resolvedPath, oldStr, newStr, replaceAll]);
      const originalOldStr = oldStr;
      if (oldStr && !content.includes(oldStr) && (
        this.appliedReplacements.get(replacementKey) === this.computeHash(content)
        || (Boolean(newStr) && hasAppliedBlock(content, oldStr, newStr))
      )) {
        return { success: true, output: `No-op: edit already applied in ${filePath}; file unchanged.` };
      }
      let matchDiagnostic = '';
      // Multi-strategy matching: exact → flexible → regex → fuzzy
      // Multi-strategy matching: exact → flexible → unicode → regex → fuzzy,
      // then an LCS fallback. Every strategy reports WHERE it found the text:
      // the edit is spliced at that offset (never `String.replace(matched)`,
      // which would rewrite the first copy of the text, maybe elsewhere).
      let matchIndex = -1;
      let approximate = false;
      let candidates = 1;
      const strategyResult = content === '' && oldStr === ''
        ? { matched: '', strategy: 'exact' as const, confidence: 1, index: 0, candidates: 1 }
        : multiStrategyMatch(content, oldStr);

      if (!strategyResult) {
        // All strategies failed — fall back to LCS-based fuzzy as last resort
        const lcsResult = findBestFuzzyMatch(content, oldStr, 0.9);
        if (lcsResult) {
          logger.debug("LCS fuzzy match applied", { startIndex: lcsResult.startIndex });
          matchDiagnostic = `Match recovered using LCS fuzzy matching.\n${explainEditMismatch(content, originalOldStr, lcsResult.startIndex)}`;
          // A '\r' ending the last window line belongs to the line ending.
          oldStr = lcsResult.match.endsWith("\r") && !oldStr.endsWith("\r")
            ? lcsResult.match.slice(0, -1)
            : lcsResult.match;
          matchIndex = lcsResult.startIndex;
          approximate = true;
          candidates = lcsResult.ties ?? 1;
        } else {
          const suggestions = suggestWhitespaceFixes(oldStr, content);
          const { diagnostic: mismatch, request: safe } = editMismatchEvidence(content, oldStr);
          let errorMessage = `String not found in file: "${previewPrefix(safe, 100)}${safe.length > 100 ? '...' : ''}"`;

          if (suggestions.length > 0) {
            errorMessage += '\n\nPossible issues:\n' + suggestions.map(s => `  - ${s}`).join('\n');
          }

          if (oldStr.includes('\n')) {
            errorMessage += '\n\nTip: For multi-line replacements, ensure exact whitespace match or use line-based editing.';
          }

          return {
            success: false,
            error: `${errorMessage}\n\n${mismatch}`,
          };
        }
      } else if (strategyResult.strategy !== 'exact') {
        // Used a non-exact strategy — log and use the matched text
        logger.debug(`Edit match via ${strategyResult.strategy} strategy (confidence: ${strategyResult.confidence.toFixed(2)})`);
        const searched = oldStr;
        matchDiagnostic = `Match recovered using ${strategyResult.strategy} whitespace/text matching.\n${explainEditMismatch(content, originalOldStr, strategyResult.index)}`;
        oldStr = strategyResult.matched;
        // Line-based flexible match: old_str may have omitted the block's
        // indentation, so new_str is re-based onto the indentation found.
        const at = content.indexOf(oldStr);
        if (strategyResult.strategy === 'flexible' && (at === 0 || content[at - 1] === '\n')) {
          newStr = rebaseIndentation(searched, oldStr, newStr);
        }
        matchIndex = strategyResult.index;
        approximate = true;
      } else {
        matchIndex = strategyResult.index;
      }
      if (strategyResult) candidates = strategyResult.candidates;

      // Approximate matches locate ONE window; "all occurrences" would have to
      // guess the others. Refuse rather than rewrite the wrong places.
      if (approximate && replaceAll) {
        return {
          success: false,
          error: "replace_all needs an exact match: old_str only matched approximately (whitespace, typographic characters or fuzzy). Provide the exact text, or edit the occurrences one by one.",
        };
      }
      if (matchIndex < 0 || content.slice(matchIndex, matchIndex + oldStr.length) !== oldStr) {
        return {
          success: false,
          error: "Internal error: the matched text is not at the reported offset. Nothing was changed.",
        };
      }
      // Ambiguïté (match exact) : sans replace_all, plusieurs occurrences = on ne devine pas
      // laquelle viser (comme Claude Code : demander plus de contexte).
      // Exact: occurrences of the text. Approximate: equivalent windows found
      // by the strategy (equal ignoring whitespace/line endings/typography,
      // regex hits, fuzzy ties) — the matched text itself may sit elsewhere
      // inside a longer line without being a candidate.
      const occurrences = oldStr === '' ? 1 : approximate ? candidates : content.split(oldStr).length - 1;
      if (occurrences > 1 && !replaceAll) {
        return {
          success: false,
          error: `${occurrences} occurrences de old_str : ajoute du contexte pour la rendre unique, ou utilise replace_all. Le fichier n'a pas été modifié.`,
        };
      }
      const applyEdit = (): string =>
        replaceAll
          ? content.split(oldStr).join(newStr)
          : content.slice(0, matchIndex) + newStr + content.slice(matchIndex + oldStr.length);

      // Fins de ligne : un new_str en LF dans une zone CRLF doit devenir CRLF.
      newStr = adaptNewStrEol(newStr, oldStr, content);

      // Omission placeholder detection: block edits that would delete code
      const omissionResult = detectOmissionPlaceholders(newStr, oldStr);
      if (omissionResult.hasOmissions) {
        return {
          success: false,
          error: formatOmissionError(omissionResult),
        };
      }

      const codeCheck = checkGeneratedCode([{ displayPath: filePath, baseContent: oldStr, newContent: newStr }]);
      if (codeCheck.blocked) {
        return { success: false, error: codeCheck.error };
      }


      if (this.shouldReviewFileChange() || !getWorkspaceIsolation().isWorkspaceWrite(resolvedPath)) {
        // Function replacement so the preview matches the actual write below
        // (and doesn't expand `$`-patterns in newStr — see the write path).
        const previewContent = applyEdit();
        const oldLines = content.split("\n");
        const newLines = previewContent.split("\n");
        const diffContent = this.generateDiff(oldLines, newLines, filePath, PROPOSED_CHANGE_PREFIX);

        const confirmationResult =
          await this.confirmationService.requestConfirmation(
            {
              operation: `Edit file${replaceAll && occurrences > 1 ? ` (${occurrences} occurrences)` : ''}`,
              filename: filePath,
              approvalKey: buildToolApprovalKey('file', { path: resolvedPath, before: content, after: previewContent }, process.cwd()),
              showVSCodeOpen: false,
              content: diffContent,
            },
            "file"
          );

        if (!confirmationResult.confirmed) {
          return {
            success: false,
            error: confirmationResult.feedback || "File edit cancelled by user",
            actionDecision: confirmationResult.actionDecision,
          };
        }
      }

      // Use a replacement FUNCTION for the single-occurrence path: passing
      // newStr as a plain string makes String.replace interpret `$`-patterns in
      // it ($&, $$, $`, $', $n) — so replacing with code containing "$&" would
      // insert the matched text and "$`" the whole preceding file, corrupting
      // the edit. `() => newStr` inserts it verbatim. (split/join is already
      // literal for replaceAll.)
      const newContent = applyEdit();

      // Diff-review gate — the matching cascade above resolved the fragment
      // to FULL resulting content, which is exactly what the gate reviews.
      // Runs AFTER the user confirmation (complements the human gate).
      const gate = await maybeReviewGatedWrite({
        baseDirectory: this.baseDirectory,
        resolvedPath,
        displayPath: filePath,
        newContent,
        intent: `str_replace in ${filePath}`,
        originLabel: "str_replace",
      });
      if (gate.gated && !gate.ok) {
        return { success: false, error: gate.error, actionDecision: gate.actionDecision };
      }
      const gatedSummary = gate.gated && gate.ok ? gate.summary : null;
      if (!gate.gated) {
        await this.vfs.writeFile(resolvedPath, newContent, "utf-8");
      }
      recordAgentFileModification(resolvedPath);

      this.appliedReplacements.set(replacementKey, this.computeHash(newContent));
      this.editHistory.push({
        command: "str_replace",
        path: filePath,
        resolvedPath,
        old_str: oldStr,
        new_str: newStr,
        previousContent: content,
        fileHash: this.computeHash(newContent),
      });

      const oldLines = content.split("\n");
      const newLines = newContent.split("\n");
      const diff = this.generateDiff(oldLines, newLines, filePath);
      const syntaxWarning = postWriteSyntaxWarning(resolvedPath, filePath);

      return {
        success: true,
        output: [diff, matchDiagnostic, gatedSummary].filter(Boolean).join('\n\n') + syntaxWarning + codeCheck.warning,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Error replacing text in ${filePath}: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Create a new file with the specified content
   *
   * Only replaces an existing file if it is unchanged output from this tool.
   * Creates parent directories if they don't exist.
   *
   * @param filePath - Path where the new file should be created
   * @param content - Content to write to the file
   * @returns Unified diff showing the file creation, or error
   */
  async create(filePath: string, content: string): Promise<ToolResult> {
    try {
      const pathValidation = this.vfs.resolvePath(filePath, this.baseDirectory, 'write');
      if (!pathValidation.valid) {
        return { success: false, error: pathValidation.error };
      }
      const resolvedPath = pathValidation.resolved;

      // Check if file already exists - prevent accidental overwrite. A file
      // this tool wrote in the session and that nobody changed since may be
      // replaced: it is the agent's own output, not user data.
      let previousContent: string | undefined;
      if (await this.vfs.exists(resolvedPath)) {
        // Windows access() can see a dangling link even though stat() cannot
        // find its target. The VFS revalidates the write at the point of use.
        const stats = await this.vfs.stat(resolvedPath).catch((error: NodeJS.ErrnoException) => {
          if (process.platform === 'win32' && error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (stats?.isFile()) {
          const ownHash = this.selfWritten.get(resolvedPath);
          const current = ownHash ? await this.vfs.readFile(resolvedPath, 'utf-8') : undefined;
          if (!ownHash || current === undefined || this.computeHash(current) !== ownHash) {
            return {
              success: false,
              error: `File already exists: ${filePath}. Read it with view_file, then modify it with str_replace_editor; create_file only creates new files or replaces a file it wrote itself in this session.`,
            };
          }
          previousContent = current;
        }
      }

      // Omission placeholder detection: block file creation with placeholders
      const omissionResult = detectOmissionPlaceholders(content);
      if (omissionResult.hasOmissions) {
        return {
          success: false,
          error: formatOmissionError(omissionResult),
        };
      }

      const codeCheck = checkGeneratedCode([{ displayPath: filePath, newContent: content }]);
      if (codeCheck.blocked) {
        return { success: false, error: codeCheck.error };
      }

      // Check if user has already accepted file operations for this session
      if (this.shouldReviewFileChange()) {
        // Create a diff-style preview for file creation
        const contentLines = previewLines(content);
        const diffContent = [
          `Will create ${filePath}`,
          `--- /dev/null`,
          `+++ ${diffHeaderPath('b', filePath)}`,
          `@@ -0,0 +1,${contentLines.length} @@`,
          ...contentLines.map((line) => `+${line}`),
        ].join("\n");

        const confirmationResult =
          await this.confirmationService.requestConfirmation(
            {
              operation: "Write",
              filename: filePath,
              approvalKey: buildToolApprovalKey('file', { path: resolvedPath, before: previousContent, after: content }, process.cwd()),
              showVSCodeOpen: false,
              content: diffContent,
            },
            "file"
          );

        if (!confirmationResult.confirmed) {
          return {
            success: false,
            error:
              confirmationResult.feedback || "File creation cancelled by user",
            actionDecision: confirmationResult.actionDecision,
          };
        }
      }

      // Diff-review gate — covers create_file AND its write_file alias.
      // Runs AFTER the user confirmation above (the review complements the
      // human gate, it never replaces it); see tools/review-gate-helper.ts.
      const gate = await maybeReviewGatedWrite({
        baseDirectory: this.baseDirectory,
        resolvedPath,
        displayPath: filePath,
        newContent: content,
        intent: `create ${filePath}`,
        originLabel: "create_file",
      });
      if (gate.gated && !gate.ok) {
        return { success: false, error: gate.error, actionDecision: gate.actionDecision };
      }
      if (gate.gated && gate.ok) {
        recordAgentFileModification(resolvedPath);
        this.selfWritten.set(resolvedPath, this.computeHash(content));
        this.editHistory.push({
          command: "create",
          path: filePath,
          resolvedPath,
          content,
          previousContent,
          fileHash: this.computeHash(content),
        });
        const gatedDiff = this.generateDiff([], content.split("\n"), filePath);
        return {
          success: true,
          output: `${gatedDiff}\n\n${gate.summary}${postWriteSyntaxWarning(resolvedPath, filePath)}${codeCheck.warning}`,
        };
      }

      const dir = path.dirname(resolvedPath);
      if (!await this.vfs.exists(dir)) await this.vfs.ensureDir(dir);
      await this.vfs.writeFile(resolvedPath, content, "utf-8");
      recordAgentFileModification(resolvedPath);
      this.selfWritten.set(resolvedPath, this.computeHash(content));

      this.editHistory.push({
        command: "create",
        path: filePath,
        resolvedPath,
        content,
        previousContent,
        fileHash: this.computeHash(content),
      });

      // Generate diff output using the same method as str_replace
      const oldLines: string[] = []; // Empty for new files
      const newLines = content.split("\n");
      const diff = this.generateDiff(oldLines, newLines, filePath);

      return {
        success: true,
        output: diff + postWriteSyntaxWarning(resolvedPath, filePath) + codeCheck.warning,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Error creating ${filePath}: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Replace a range of lines in a file
   *
   * @param filePath - Path to the file to edit
   * @param startLine - First line to replace (1-indexed, inclusive)
   * @param endLine - Last line to replace (1-indexed, inclusive)
   * @param newContent - Content to insert (can be multiple lines)
   * @returns Unified diff showing the changes, or error
   */
  async replaceLines(
    filePath: string,
    startLine: number,
    endLine: number,
    newContent: string
  ): Promise<ToolResult> {
    try {
      const pathValidation = this.resolveForEdit(filePath);
      if (!pathValidation.valid) {
        return { success: false, error: pathValidation.error };
      }
      const resolvedPath = pathValidation.resolved;

      if (!(await this.vfs.exists(resolvedPath))) {
        return {
          success: false,
          error: `File not found: ${filePath}`,
        };
      }

      const readResult = await readEditableText(this.vfs, resolvedPath, filePath);
      if (!readResult.ok) {
        return { success: false, error: readResult.error };
      }
      const fileContent = readResult.text;
      const lines = fileContent.split("\n");
      // Fichier CRLF : chaque ligne écrite porte son \r, sauf la dernière
      // ligne du fichier qui n'a pas de terminateur.
      const crlf = usesCrlf(fileContent);
      const toFileLines = (text: string): string[] => {
        const parts = text.split("\n").map((l) => (crlf ? l.replace(/\r$/, "") : l));
        return crlf
          ? parts.map((l, i) => (i < parts.length - 1 || endLine < lines.length ? `${l}\r` : l))
          : parts;
      };
      
      if (startLine < 1 || startLine > lines.length) {
        return {
          success: false,
          error: `Invalid start line: ${startLine}. File has ${lines.length} lines.`,
        };
      }
      
      if (endLine < startLine || endLine > lines.length) {
        return {
          success: false,
          error: `Invalid end line: ${endLine}. Must be between ${startLine} and ${lines.length}.`,
        };
      }

      const codeCheck = checkGeneratedCode([{
        displayPath: filePath,
        baseContent: lines.slice(startLine - 1, endLine).join("\n"),
        newContent,
      }]);
      if (codeCheck.blocked) {
        return { success: false, error: codeCheck.error };
      }

      if (this.shouldReviewFileChange()) {
        const newLines = [...lines];
        const replacementLines = toFileLines(newContent);
        newLines.splice(startLine - 1, endLine - startLine + 1, ...replacementLines);
        
        const diffContent = this.generateDiff(lines, newLines, filePath, PROPOSED_CHANGE_PREFIX);

        const confirmationResult =
          await this.confirmationService.requestConfirmation(
            {
              operation: `Replace lines ${startLine}-${endLine}`,
              filename: filePath,
              approvalKey: buildToolApprovalKey('file', { path: resolvedPath, before: fileContent, after: newLines.join('\n') }, process.cwd()),
              showVSCodeOpen: false,
              content: diffContent,
            },
            "file"
          );

        if (!confirmationResult.confirmed) {
          return {
            success: false,
            error: confirmationResult.feedback || "Line replacement cancelled by user",
            actionDecision: confirmationResult.actionDecision,
          };
        }
      }

      const replacementLines = toFileLines(newContent);
      lines.splice(startLine - 1, endLine - startLine + 1, ...replacementLines);
      const newFileContent = lines.join("\n");

      // Diff-review gate — resolved to FULL content, same as str_replace/create.
      // Without this, CODEBUDDY_DIFF_REVIEW was silently bypassed for
      // replace_lines (an ungated write path the gate is meant to close).
      const gate = await maybeReviewGatedWrite({
        baseDirectory: this.baseDirectory,
        resolvedPath,
        displayPath: filePath,
        newContent: newFileContent,
        intent: `replace_lines ${startLine}-${endLine} in ${filePath}`,
        originLabel: "replace_lines",
      });
      if (gate.gated && !gate.ok) {
        return { success: false, error: gate.error, actionDecision: gate.actionDecision };
      }
      const gatedSummary = gate.gated && gate.ok ? gate.summary : null;
      if (!gate.gated) {
        await this.vfs.writeFile(resolvedPath, newFileContent, "utf-8");
      }
      recordAgentFileModification(resolvedPath);

      this.editHistory.push({
        command: "str_replace",
        path: filePath,
        resolvedPath,
        old_str: `lines ${startLine}-${endLine}`,
        new_str: newContent,
        previousContent: fileContent,
        fileHash: this.computeHash(newFileContent),
      });

      const oldLines = fileContent.split("\n");
      const diff = this.generateDiff(oldLines, lines, filePath);

      return {
        success: true,
        output: (gatedSummary ? `${diff}\n\n${gatedSummary}` : diff) + codeCheck.warning,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Error replacing lines in ${filePath}: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Insert content at a specific line in a file
   *
   * @param filePath - Path to the file to edit
   * @param insertLine - Line number where content will be inserted (1-indexed)
   * @param content - Content to insert (can be multiple lines)
   * @returns Success message or error
   */
  async insert(
    filePath: string,
    insertLine: number,
    content: string
  ): Promise<ToolResult> {
    try {
      const pathValidation = this.resolveForEdit(filePath);
      if (!pathValidation.valid) {
        return { success: false, error: pathValidation.error };
      }
      const resolvedPath = pathValidation.resolved;

      if (!(await this.vfs.exists(resolvedPath))) {
        return {
          success: false,
          error: `File not found: ${filePath}`,
        };
      }

      const readResult = await readEditableText(this.vfs, resolvedPath, filePath);
      if (!readResult.ok) {
        return { success: false, error: readResult.error };
      }
      const fileContent = readResult.text;
      const lines = fileContent.split("\n");
      // Fichier CRLF : la ligne insérée porte son \r (sauf en toute fin, sans terminateur).
      const crlf = usesCrlf(fileContent);

      const insertedText = crlf
        ? `${content.replace(/\r?\n/g, "\r\n").replace(/\r$/, "")}${insertLine - 1 < lines.length ? "\r" : ""}`
        : content;

      // Validate insert line
      if (insertLine < 1 || insertLine > lines.length + 1) {
        return {
          success: false,
          error: `Invalid insert line: ${insertLine}. Must be between 1 and ${lines.length + 1}.`,
        };
      }

      const codeCheck = checkGeneratedCode([{ displayPath: filePath, newContent: content }]);
      if (codeCheck.blocked) {
        return { success: false, error: codeCheck.error };
      }

      // Request confirmation for insert operation
      if (this.shouldReviewFileChange()) {
        const previewLines = [...lines];
        previewLines.splice(insertLine - 1, 0, insertedText);
        const diffContent = this.generateDiff(lines, previewLines, filePath, PROPOSED_CHANGE_PREFIX);

        const confirmationResult =
          await this.confirmationService.requestConfirmation(
            {
              operation: `Insert at line ${insertLine}`,
              filename: filePath,
              approvalKey: buildToolApprovalKey('file', { path: resolvedPath, before: fileContent, after: previewLines.join('\n') }, process.cwd()),
              showVSCodeOpen: false,
              content: diffContent,
            },
            "file"
          );

        if (!confirmationResult.confirmed) {
          return {
            success: false,
            error: confirmationResult.feedback || "Insert operation cancelled by user",
            actionDecision: confirmationResult.actionDecision,
          };
        }
      }

      lines.splice(insertLine - 1, 0, insertedText);
      const newContent = lines.join("\n");

      // Diff-review gate — resolved to FULL content, same as str_replace/create.
      // Without this, CODEBUDDY_DIFF_REVIEW was silently bypassed for insert.
      const gate = await maybeReviewGatedWrite({
        baseDirectory: this.baseDirectory,
        resolvedPath,
        displayPath: filePath,
        newContent,
        intent: `insert at line ${insertLine} in ${filePath}`,
        originLabel: "insert",
      });
      if (gate.gated && !gate.ok) {
        return { success: false, error: gate.error, actionDecision: gate.actionDecision };
      }
      const gatedSummary = gate.gated && gate.ok ? gate.summary : null;
      if (!gate.gated) {
        await this.vfs.writeFile(resolvedPath, newContent, "utf-8");
      }
      recordAgentFileModification(resolvedPath);

      this.editHistory.push({
        command: "insert",
        path: filePath,
        resolvedPath,
        insert_line: insertLine,
        content,
        previousContent: fileContent,
        fileHash: this.computeHash(newContent),
      });

      // Generate diff like strReplace for consistency
      const oldLines = fileContent.split("\n");
      const newLines = newContent.split("\n");
      const diff = this.generateDiff(oldLines, newLines, filePath);

      return {
        success: true,
        output: (gatedSummary ? `${diff}\n\n${gatedSummary}` : diff) + postWriteSyntaxWarning(resolvedPath, filePath) + codeCheck.warning,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Error inserting content in ${filePath}: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Undo the last edit operation
   *
   * Supports undoing: str_replace, create, and insert operations.
   * Note: Undo is best-effort and may fail if the file was modified externally.
   *
   * @returns Success message or error if no edits to undo
   */
  /** Compute SHA-256 hash of content for undo verification */
  private computeHash(content: string): string {
    return createHash('sha256').update(content).digest('hex').substring(0, 16);
  }

  async undoEdit(): Promise<ToolResult> {
    const lastEdit = this.editHistory[this.editHistory.length - 1];
    if (!lastEdit) {
      return {
        success: false,
        error: "No edits to undo",
      };
    }

    try {
      // Verify every operation, including deletion of a newly created file.
      const target = lastEdit.resolvedPath ?? lastEdit.path;
      if (!target || !lastEdit.fileHash) {
        return { success: false, error: 'Cannot undo: no target or post-edit hash was recorded.' };
      }
      try {
        const currentContent = await this.vfs.readFile(target, 'utf-8');
        const currentHash = this.computeHash(currentContent);
        if (currentHash !== lastEdit.fileHash) {
          return {
            success: false,
            error: `Cannot undo: ${lastEdit.path} was modified externally since the last edit. Expected hash ${lastEdit.fileHash}, got ${currentHash}.`,
          };
        }
      } catch {
        return { success: false, error: `Cannot undo: ${lastEdit.path} is no longer readable.` };
      }

      switch (lastEdit.command) {
        case "str_replace":
        case "insert":
          // Restore the exact pre-edit content: no occurrence guessing, no line counting.
          if (lastEdit.previousContent !== undefined) {
            await this.vfs.writeFile(target, lastEdit.previousContent, "utf-8");
          } else {
            return { success: false, error: `Cannot undo ${lastEdit.command}: no pre-edit snapshot was recorded.` };
          }
          break;

        case "create":
          if (lastEdit.previousContent !== undefined) {
            await this.vfs.writeFile(target, lastEdit.previousContent, 'utf-8');
          } else {
            await this.vfs.remove(target);
          }
          break;

        default:
          return { success: false, error: `Cannot undo ${lastEdit.command}: unsupported operation.` };
      }

      recordAgentFileModification(target);

      // Only create restores known own output. Undoing an edit may restore user data.
      if (lastEdit.command === 'create') {
        if (lastEdit.previousContent !== undefined) {
          this.selfWritten.set(target, this.computeHash(lastEdit.previousContent));
        } else {
          this.selfWritten.delete(target);
        }
      }

      // Only now is the edit really undone: drop it from the history.
      this.editHistory.pop();

      return {
        success: true,
        output: `Successfully undid ${lastEdit.command} operation`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Error undoing edit: ${getErrorMessage(error)}`,
      };
    }
  }

  // Note: Old findFuzzyMatch, normalizeForComparison, and isSimilarStructure
  // have been replaced by the improved fuzzy-match.ts utility which uses
  // LCS-based similarity matching like mistral-vibe's difflib.SequenceMatcher

  /**
   * Generate unified diff between old and new content
   * Uses shared diff-generator utility for consistent diff output across tools
   */
  private generateDiff(
    oldLines: string[],
    newLines: string[],
    filePath: string,
    /** PROPOSED_CHANGE_PREFIX for an approval preview; "Updated" after the write. */
    summaryPrefix?: string
  ): string {
    return sharedGenerateDiff(oldLines, newLines, filePath, summaryPrefix ? { summaryPrefix } : {}).diff;
  }

  getEditHistory(): EditorCommand[] {
    return [...this.editHistory];
  }
}
