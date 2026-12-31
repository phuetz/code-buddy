// Shared by permission checks and the applier. No tool or workspace initialization.
export interface FileOp {
  type: 'add' | 'delete' | 'update';
  path: string;
  moveTo?: string;
  hunks?: Hunk[];
  content?: string;
}

export interface Hunk {
  header?: string;
  oldLines: string[];
  newLines: string[];
}

// ============================================================================
// Parser
// ============================================================================

/**
 * Parse a patch string into FileOp operations.
 */
export function parsePatch(patchText: string): FileOp[] {
  const ops: FileOp[] = [];

  let text = patchText.trim();
  // Strip heredoc wrappers (GPT sometimes wraps in <<'EOF'...EOF)
  text = text.replace(/^<<['"]?EOF['"]?\s*\n/i, '').replace(/\nEOF\s*$/i, '');

  const beginIdx = text.indexOf('*** Begin Patch');
  const endIdx = text.indexOf('*** End Patch');
  if (beginIdx < 0) return ops;

  const body = text.substring(
    text.indexOf('\n', beginIdx) + 1,
    endIdx >= 0 ? endIdx : undefined,
  );

  // A patch pasted with CRLF must not carry '\r' into the lines it writes.
  const lines = body.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) { i++; continue; }

    if (line.startsWith('*** Add File: ')) {
      const filePath = line.slice('*** Add File: '.length).trim();
      const contentLines: string[] = [];
      i++;
      let addLine = lines[i];
      while (i < lines.length && addLine !== undefined && !addLine.startsWith('***') && !addLine.startsWith('@@')) {
        if (addLine.startsWith('+')) {
          contentLines.push(addLine.slice(1));
        }
        i++;
        addLine = lines[i];
      }
      ops.push({ type: 'add', path: filePath, content: contentLines.join('\n') });

    } else if (line.startsWith('*** Delete File: ')) {
      const filePath = line.slice('*** Delete File: '.length).trim();
      ops.push({ type: 'delete', path: filePath });
      i++;

    } else if (line.startsWith('*** Update File: ')) {
      const filePath = line.slice('*** Update File: '.length).trim();
      let moveTo: string | undefined;
      i++;

      const moveLine = lines[i];
      if (i < lines.length && moveLine !== undefined && moveLine.startsWith('*** Move to: ')) {
        moveTo = moveLine.slice('*** Move to: '.length).trim();
        i++;
      }

      const hunks: Hunk[] = [];
      let hunkLine = lines[i];
      while (i < lines.length && hunkLine !== undefined && !hunkLine.startsWith('*** ')) {
        // Codex format: the first hunk of a section may omit its '@@' line.
        const implicitFirstHunk = hunks.length === 0 && /^[ +-]/.test(hunkLine);
        if (hunkLine.startsWith('@@') || implicitFirstHunk) {
          const header = implicitFirstHunk ? undefined : hunkLine.slice(2).trim() || undefined;
          if (!implicitFirstHunk) i++;
          const oldLines: string[] = [];
          const newLines: string[] = [];

          let l = lines[i];
          while (i < lines.length && l !== undefined && !l.startsWith('@@') && !l.startsWith('*** ')) {
            if (l.startsWith(' ')) {
              oldLines.push(l.slice(1));
              newLines.push(l.slice(1));
            } else if (l.startsWith('-')) {
              oldLines.push(l.slice(1));
            } else if (l.startsWith('+')) {
              newLines.push(l.slice(1));
            }
            i++;
            l = lines[i];
          }
          hunks.push({ header, oldLines, newLines });
        } else {
          i++;
        }
        hunkLine = lines[i];
      }
      ops.push({ type: 'update', path: filePath, moveTo, hunks });

    } else {
      i++;
    }
  }

  return ops;
}
